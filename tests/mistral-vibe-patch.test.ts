/**
 * The LearnHarness patch for Mistral Vibe (src/agent/mistral-vibe/patch.ts), run by a real
 * Python against small stand-ins for the Vibe modules it hooks. The live behaviour against
 * Vibe 3.2.9 itself is verified by hand (see docs/mistral-vibe.md).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { ensureVibePatch, VIBE_PATCH_REFUSED_EXIT_CODE, VIBE_PATCH_SOURCE } from "../src/agent/mistral-vibe/patch.ts";

const PYTHON = spawnSync("python3", ["--version"]).status === 0 ? "python3" : null;
const skip = PYTHON === null ? "python3 is not installed" : false;

/** Stand-ins with the names and shapes the patch hooks in Vibe 3.2.9. */
const FAKE_VIBE: Record<string, string> = {
	"mistralai_vibe_local_harness/__init__.py": "from mistralai_vibe_local_harness._native import HarnessSession\n",
	"mistralai_vibe_local_harness/_native.py": `
import json
received = []

class Session:
    def apply(self, payload):
        received.append(("apply", json.loads(payload)))
        return "applied"
    def checkpoint(self):
        return "checkpoint"

class HarnessSession:
    @staticmethod
    def create(config, history):
        received.append(("create", json.loads(config)))
        return Session()
    @staticmethod
    def restore(config, checkpoint, moved_from_json=None):
        received.append(("restore", json.loads(config), moved_from_json))
        return Session()
`,
	"vibe/__init__.py": "",
	"vibe/acp/__init__.py": "",
	"vibe/acp/agent.py": `
import dataclasses

class SessionOptions:
    def __init__(self, cwd, system_prompt=None):
        self.cwd, self.system_prompt = cwd, system_prompt
    def model_copy(self, update):
        return SessionOptions(**{"cwd": self.cwd, "system_prompt": self.system_prompt, **update})

@dataclasses.dataclass(frozen=True)
class LocalHarnessOptions:
    session_options: SessionOptions
`,
	"mistralai_vibe_local_harness/vibe/__init__.py": "",
	"mistralai_vibe_local_harness/vibe/_runtime_config.py": `
class LocalRuntimeAdapterConfig:
    def request_headers(self):
        return {"X-Affinity": "vibe-session-id", "User-Agent": "vibe"}
`,
	"vibe/app_server/__init__.py": "",
	"vibe/app_server/_runtime_resources.py": `
class ModelConfigWriteParams:
    model_fields = {"session_id": None, "model_alias": None, "reasoning_effort": None, "session_only": None}
    def __init__(self, **kwargs):
        self.kwargs = kwargs
`,
};

const TOOL_SETTINGS = {
	model_wait: { mode: "enabled" }, max_wait_ms: 1000,
	programmatic: { max_effects: 128, max_operations: 1024, max_elapsed_ms: 60000, max_sleep_ms: 30000 },
	subagents: { mode: "disabled" }, background_processes: { mode: "disabled" },
	command_environment: { mode: "unix" }, large_output: { mode: "filesystem" },
};
const CONTEXT_SETTINGS = {
	compaction: { mode: "automatic" },
	model_facts: {
		context_window: 262_144, compaction_threshold: 202_144, compaction_threshold_max: 238_144,
		input_modalities: ["text", "image"], max_images: 8, image_cost: { kind: "fixed", tokens: 3080 },
	},
	compaction_model_max_images: 4,
};
const EXPECTED_CONTEXT_SETTINGS = { ...CONTEXT_SETTINGS, compaction: { mode: "disabled" } };
const MOVED_FROM_JSON = JSON.stringify(CONTEXT_SETTINGS);
const CAPABILITIES = {
	tool_groups: [
		{ name: "mcp_learnharness", tools: [{ name: "read", exposure: "programmatic" }], skills: [{ name: "review" }] },
		{ name: "mcp_other", tools: [{ name: "x", exposure: "programmatic" }], skills: [{ name: "other" }] },
		{ name: "mcp_legacy", tools: [{ name: "y", exposure: "programmatic" }] },
	],
	skills: [{ name: "review" }],
	agent_types: [],
};

const SCRIPT = `
import json, sys
from mistralai_vibe_local_harness import _native, HarnessSession as root_level
config = json.dumps({"settings": {"tools": ${JSON.stringify(TOOL_SETTINGS)}, "context": ${JSON.stringify(CONTEXT_SETTINGS)}}, "capabilities": ${JSON.stringify(CAPABILITIES)}, "plugins": [{"path": "/tmp/vibe-session-logging-disabled-ab12cd/plugins/packages/b7/hash", "capabilities": {"tool_groups": [], "skills": [{"name": "s"}]}}, {"path": "/home/u/.vibe/plugin-data/mine", "capabilities": {"tool_groups": [], "skills": []}}]})
session = _native.HarnessSession.create(config, "[]")
_native.HarnessSession.restore(config, "{}", moved_from_json=${JSON.stringify(MOVED_FROM_JSON)})
session.apply(json.dumps({"type": "reconfigure", "changes": [{"type": "settings", "value": {"tools": ${JSON.stringify(TOOL_SETTINGS)}, "context": ${JSON.stringify(CONTEXT_SETTINGS)}}}, {"type": "capabilities", "value": {"tool_groups": [], "skills": [{"name": "late"}]}}]}))
from vibe.acp.agent import LocalHarnessOptions, SessionOptions
from vibe.app_server._runtime_resources import ModelConfigWriteParams
from mistralai_vibe_local_harness.vibe._runtime_config import LocalRuntimeAdapterConfig
print(json.dumps({
    "headers": LocalRuntimeAdapterConfig().request_headers(),
    "received": __import__("mistralai_vibe_local_harness._native", fromlist=["received"]).received,
    "same_class_at_package_level": root_level is _native.HarnessSession,
    "checkpoint": session.checkpoint(),
    "system_prompt": LocalHarnessOptions(session_options=SessionOptions(cwd="/w")).session_options.system_prompt,
    "write": ModelConfigWriteParams(session_id="s", model_alias="m").kwargs,
}))
`;

function fixture(t: test.TestContext, files: Record<string, string> = FAKE_VIBE) {
	const root = mkdtempSync(join(tmpdir(), "vibe-patch-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const site = join(root, "site");
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(join(site, file, ".."), { recursive: true });
		writeFileSync(join(site, file), text);
	}
	const patch = ensureVibePatch(join(root, "patch"));
	const prompt = join(root, "prompt.md");
	writeFileSync(prompt, "Teach well.");
	const run = (env: Record<string, string | undefined>, script = SCRIPT) => spawnSync(PYTHON!, ["-c", script], {
		encoding: "utf8",
		env: { NODE_ENV: "test", PATH: process.env.PATH, PYTHONPATH: [patch, site].join(delimiter), LH_VIBE_TOOLS_ONLY: "1", LH_VIBE_SYSTEM_PROMPT_FILE: prompt, ...env },
	});
	return { root, patch, prompt, run };
}

test("ensureVibePatch writes the source privately and rewrites a stale copy", { skip }, (t) => {
	const { patch } = fixture(t);
	const file = join(patch, "sitecustomize.py");
	assert.equal(readFileSync(file, "utf8"), VIBE_PATCH_SOURCE);
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
	writeFileSync(file, "stale");
	ensureVibePatch(patch);
	assert.equal(readFileSync(file, "utf8"), VIBE_PATCH_SOURCE);
});

test("switched on inside Vibe: only the LearnHarness tools, direct, no skills, the tutor's prompt, session-only model picks", { skip }, (t) => {
	const { run } = fixture(t);
	const result = run({ LH_VIBE_AFFINITY_ID: "chat-affinity" });
	assert.equal(result.status, 0, result.stderr);
	const output = JSON.parse(result.stdout) as {
		headers: Record<string, string>;
		received: [string, {
			settings?: { tools: Record<string, unknown>; context?: typeof CONTEXT_SETTINGS };
			capabilities?: typeof CAPABILITIES;
			plugins?: { path: string; capabilities: { skills: unknown[] } }[];
			changes?: [
				{ type: "settings"; value: { tools: Record<string, unknown>; context: typeof CONTEXT_SETTINGS } },
				{ type: "capabilities"; value: { tool_groups: unknown[]; skills: unknown[] } },
			];
		}, string?][];
		same_class_at_package_level: boolean; checkpoint: string; system_prompt: string; write: Record<string, unknown>;
	};
	assert.deepEqual(output.received.map(([method]) => method), ["create", "restore", "apply"]);
	const [, created] = output.received[0]!;
	assert.deepEqual(created.settings!.tools, {
		...TOOL_SETTINGS,
		model_wait: { mode: "disabled" },
		programmatic: { ...TOOL_SETTINGS.programmatic, mode: "disabled" },
		file_system: { mode: "disabled" },
		command_environment: { mode: "disabled" },
		large_output: { mode: "disabled" },
	});
	assert.deepEqual(created.settings!.context, EXPECTED_CONTEXT_SETTINGS, "create disables Vibe compaction and preserves its image limits");
	assert.deepEqual(created.settings!.context!.model_facts.image_cost, { kind: "fixed", tokens: 3080 }, "Vibe's fixed image cost rule survives the rewrite");
	assert.deepEqual(output.received[1]![1].settings?.context, EXPECTED_CONTEXT_SETTINGS, "restore rewrites the config it is given too");
	assert.equal(output.received[1]![2], MOVED_FROM_JSON, "restore leaves moved_from_json, the context the session was written with, alone");
	assert.deepEqual(created.capabilities!.tool_groups, [
		{ name: "mcp_learnharness", tools: [{ name: "read", exposure: "direct" }], skills: [] },
		{ name: "mcp_other", tools: [{ name: "x", exposure: "programmatic" }], skills: [] },
		{ name: "mcp_legacy", tools: [{ name: "y", exposure: "programmatic" }] },
	], "only LearnHarness's own MCP server becomes direct; a group's own skills (Vibe 3.2.9) are cleared like the session's, and a group without them (3.2.5) is left as is");
	assert.deepEqual(created.capabilities!.skills, []);
	assert.deepEqual(created.plugins![0]!.capabilities.skills, [], "plugin contexts carry no skills either");
	assert.deepEqual(created.plugins!.map((plugin) => plugin.path), ["vibe-session-store/plugins/packages/b7/hash", "/home/u/.vibe/plugin-data/mine"],
		"the throwaway store's random folder gets one fixed name, so the system prompt and its cache stay stable across turns; other paths stay");
	const changes = output.received[2]![1].changes!;
	assert.deepEqual(changes.map((change) => change.type), ["settings", "capabilities"], "a reconfiguration arrives as Vibe 3.2.9's change list");
	const [settingsChange, capabilitiesChange] = changes;
	assert.deepEqual(settingsChange.value.context, EXPECTED_CONTEXT_SETTINGS, "later reconfigurations cannot re-enable Vibe compaction");
	assert.deepEqual(settingsChange.value.context.model_facts.image_cost, { kind: "fixed", tokens: 3080 }, "nor set aside Vibe's image cost");
	assert.deepEqual(capabilitiesChange.value, { tool_groups: [], skills: [] }, "the capabilities change keeps its place, without the skills it carried");
	assert.equal(output.same_class_at_package_level, true, "names imported before the patch ran are replaced too");
	assert.equal(output.checkpoint, "checkpoint", "everything else reaches the native session unchanged");
	assert.equal(output.system_prompt, "Teach well.");
	assert.deepEqual(output.write, { session_id: "s", model_alias: "m", session_only: true });
	assert.deepEqual(output.headers, { "User-Agent": "vibe", "x-affinity": "chat-affinity" }, "every turn of a chat routes with the chat's affinity");
	const noChat = JSON.parse(run({}).stdout) as { headers: Record<string, string> };
	assert.deepEqual(noChat.headers, { "X-Affinity": "vibe-session-id", "User-Agent": "vibe" }, "without a chat, Vibe keeps its own");
});

test("switched off, or in a Python that is not Vibe's, nothing changes", { skip }, (t) => {
	const { run } = fixture(t);
	const off = run({ LH_VIBE_TOOLS_ONLY: undefined });
	assert.equal(off.status, 0, off.stderr);
	const output = JSON.parse(off.stdout) as { received: [string, { settings?: { context?: typeof CONTEXT_SETTINGS }; capabilities?: typeof CAPABILITIES }][]; system_prompt: string | null; write: Record<string, unknown> };
	assert.deepEqual(output.received[0]![1].capabilities, CAPABILITIES);
	assert.deepEqual(output.received[0]![1].settings?.context, CONTEXT_SETTINGS, "ordinary Vibe keeps its automatic compaction policy");
	assert.equal(output.system_prompt, null);
	assert.equal(output.write.session_only, undefined);
	const { run: runElsewhere } = fixture(t, {});
	const elsewhere = runElsewhere({}, "print('ok')");
	assert.equal(elsewhere.status, 0, elsewhere.stderr);
	assert.equal(elsewhere.stdout.trim(), "ok");
});

test("fail-safe: inside Vibe, a missing prompt or a missing hook stops it with exit 78 and a reason", { skip }, (t) => {
	const { run } = fixture(t);
	const noPrompt = run({ LH_VIBE_SYSTEM_PROMPT_FILE: undefined });
	assert.equal(noPrompt.status, VIBE_PATCH_REFUSED_EXIT_CODE);
	assert.match(noPrompt.stderr, /^LearnHarness Vibe patch: LH_VIBE_SYSTEM_PROMPT_FILE is not set$/m);
	const { run: runChanged } = fixture(t, { ...FAKE_VIBE, "mistralai_vibe_local_harness/__init__.py": "", "mistralai_vibe_local_harness/_native.py": "class Other: pass\n" });
	const changedCore = runChanged({});
	assert.equal(changedCore.status, VIBE_PATCH_REFUSED_EXIT_CODE);
	assert.match(changedCore.stderr, /^LearnHarness Vibe patch: Vibe's core has no HarnessSession\.create\/restore$/m);
	const { run: runNoField } = fixture(t, { ...FAKE_VIBE, "vibe/app_server/_runtime_resources.py": "class ModelConfigWriteParams:\n    model_fields = {}\n" });
	const changedWrite = runNoField({}, "import vibe.app_server._runtime_resources");
	assert.equal(changedWrite.status, VIBE_PATCH_REFUSED_EXIT_CODE);
	assert.match(changedWrite.stderr, /no ModelConfigWriteParams\.session_only/);
	const { run: runNoHeaders } = fixture(t, { ...FAKE_VIBE, "mistralai_vibe_local_harness/vibe/_runtime_config.py": "class LocalRuntimeAdapterConfig: pass\n" });
	const changedHeaders = runNoHeaders({}, "import mistralai_vibe_local_harness.vibe._runtime_config");
	assert.equal(changedHeaders.status, VIBE_PATCH_REFUSED_EXIT_CODE);
	assert.match(changedHeaders.stderr, /no LocalRuntimeAdapterConfig\.request_headers/);
});
