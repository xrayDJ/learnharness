/** Mistral Vibe workspace: turn folders, the agent profile and Vibe's trust file (src/agent/mistral-vibe/workspace.ts). */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { VIBE_BUILTIN_TOOLS } from "../src/agent/mistral-vibe/cli-config.ts";
import { createVibeTurnDir, isVibeWorkspaceTrusted, removeVibeTurnDir, removeVibeWorkspaceTrust, vibeAgentProfile } from "../src/agent/mistral-vibe/workspace.ts";

function scratch(t: test.TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "vibe-workspace-test-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const workspace = join(dir, "workspace");
	mkdirSync(workspace);
	return { dir, workspace, trustFile: join(dir, "trusted_folders.toml") };
}

test("a turn folder holds the tutor's prompt and the agent profile, private, inside the workspace", async (t) => {
	const { workspace } = scratch(t);
	const turn = await createVibeTurnDir("Teach fractions.", workspace);
	assert.ok(turn.startsWith(join(workspace, "turns")));
	assert.equal(readFileSync(join(turn, ".vibe", "prompts", "learnharness.md"), "utf8"), "Teach fractions.");
	assert.equal(readFileSync(join(turn, ".vibe", "agents", "learnharness.toml"), "utf8"), vibeAgentProfile());
	if (process.platform !== "win32") assert.equal(statSync(join(turn, ".vibe", "prompts", "learnharness.md")).mode & 0o777, 0o600);
	const blank = await createVibeTurnDir("  ", workspace);
	assert.equal(readFileSync(join(blank, ".vibe", "prompts", "learnharness.md"), "utf8"), "You are a helpful tutor.", "Vibe refuses a blank prompt");
	await removeVibeTurnDir(turn);
	assert.equal(existsSync(turn), false);
});

test("the agent profile names the tutor's prompt and refuses every built-in", () => {
	const profile = vibeAgentProfile();
	assert.match(profile, /^display_name = "LearnHarness"\nsystem_prompt_id = "learnharness"\n/);
	for (const tool of VIBE_BUILTIN_TOOLS) assert.ok(profile.includes(`[tools.${tool}]\npermission = "never"\n`), tool);
});

test("trust is read from Vibe's file and removing it drops only LearnHarness's own line", (t) => {
	const { workspace, trustFile } = scratch(t);
	assert.equal(isVibeWorkspaceTrusted(workspace, trustFile), false, "no file: not trusted");
	const others = '    "/home/u/a",\n    "/home/u/b",\n';
	writeFileSync(trustFile, `trusted = [\n${others}    ${JSON.stringify(workspace)},\n]\nuntrusted = [\n    "/home/u/c",\n]\n`, { mode: 0o600 });
	assert.equal(isVibeWorkspaceTrusted(workspace, trustFile), true);
	assert.equal(isVibeWorkspaceTrusted(join(workspace, "other"), trustFile), false);
	assert.equal(removeVibeWorkspaceTrust(workspace, trustFile), true);
	assert.equal(readFileSync(trustFile, "utf8"), `trusted = [\n${others}]\nuntrusted = [\n    "/home/u/c",\n]\n`);
	if (process.platform !== "win32") assert.equal(statSync(trustFile).mode & 0o777, 0o600, "the file keeps its mode");
	assert.equal(removeVibeWorkspaceTrust(workspace, trustFile), false, "nothing left to remove");
});

test("an untrusted listing is not trust, and an inline list is edited in place", (t) => {
	const { workspace, trustFile } = scratch(t);
	writeFileSync(trustFile, `trusted = []\nuntrusted = [\n    ${JSON.stringify(workspace)},\n]\n`);
	assert.equal(isVibeWorkspaceTrusted(workspace, trustFile), false);
	writeFileSync(trustFile, `trusted = ["/a", ${JSON.stringify(workspace)}]\nuntrusted = []\n`);
	assert.equal(isVibeWorkspaceTrusted(workspace, trustFile), true);
	assert.equal(removeVibeWorkspaceTrust(workspace, trustFile), true);
	assert.equal(readFileSync(trustFile, "utf8"), `trusted = ["/a"]\nuntrusted = []\n`);
});
