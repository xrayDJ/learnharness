/** Mistral Vibe opt-in, workspace trust, availability gating, catalog federation and the status endpoint. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, type TestContext } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-vibe-opt-in-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));
const { SETTINGS_FILE } = await import("../config.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { sanitizeUserSettings, providerKeyMissing, isProviderKeyRefusal } = await import("../src/core/settings.ts");
const { parseMistralVibeSettingsBody } = await import("../src/server/settings-body.ts");
const { mistralVibeAvailable, mistralVibeEnabled } = await import("../src/server/mistral-vibe-config.ts");
const { mistralVibeInstallationResponse } = await import("../src/server/mistral-vibe.ts");
const { modelCatalog } = await import("../src/server/model-catalog.ts");
const { providerKeyPresent } = await import("../src/server/keys.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { AcceptedModels } = await import("../src/agent/mistral-vibe/accepted-models.ts");
const { vibeAcceptedModels } = await import("../src/agent/mistral-vibe/models.ts");
const { isVibeWorkspaceTrusted, vibeWorkspaceDir } = await import("../src/agent/mistral-vibe/workspace.ts");
// The model list check reports "unknown" here; trust runs against the fake vibe-acp below.
vibeAcceptedModels.current = new AcceptedModels(async () => null);

const catalog = (models: string[]) => JSON.stringify({ key: { stored_at_timestamp: Math.floor(Date.now() / 1000), payload: { models: models.map((id) => ({
	id, label: id, provider: null, max_context_length: 131_072, parameters: { reasoning: ["none", "high"] }, capabilities: { completion_chat: true, function_calling: true, vision: true },
})) } } });

function setup(t: TestContext, models: string[] | null = ["mistral-medium-latest", "mistral-large-4-0"]) {
	const previous = readSettings();
	const env = { PATH: process.env.PATH, VIBE_HOME: process.env.VIBE_HOME };
	const dir = mkdtempSync(join(tmpdir(), "vibe-opt-in-"));
	// `vibe` answers --version and `vibe-acp` speaks ACP: both run the fake agent.
	const fake = fileURLToPath(new URL("./fixtures/mistral-vibe/fake-vibe-acp.mjs", import.meta.url));
	for (const name of ["vibe", "vibe-acp"]) writeFileSync(join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
	const home = join(dir, "vibe-home");
	mkdirSync(home);
	if (models) writeFileSync(join(home, "model_catalog_cache.json"), catalog(models));
	// Someone else's entry, which LearnHarness must leave alone.
	writeFileSync(join(home, "trusted_folders.toml"), 'trusted = [\n    "/home/u/project",\n]\nuntrusted = []\n');
	process.env.PATH = `${dir}${delimiter}${env.PATH ?? ""}`;
	process.env.VIBE_HOME = home;
	t.after(() => {
		if (previous) writeSettings(previous); else rmSync(SETTINGS_FILE, { force: true });
		for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		rmSync(dir, { recursive: true, force: true });
	});
	writeSettings({ version: 1 });
	return { trustFile: join(home, "trusted_folders.toml") };
}

async function save(body: unknown) {
	return PUT(new Request("http://test/api/settings/mistralVibe", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		{ params: Promise.resolve({ section: "mistralVibe" }) });
}

test("opt-in parses strictly and malformed stored values never enable the CLI", () => {
	assert.deepEqual(parseMistralVibeSettingsBody({ enabled: true, extra: 1 }), { ok: true, settings: { enabled: true } });
	for (const raw of [true, null, [], { enabled: "true" }]) assert.equal(parseMistralVibeSettingsBody(raw).ok, false);
	for (const raw of [null, [], true, { enabled: 1 }]) assert.notEqual(sanitizeUserSettings({ version: 1, mistralVibe: raw })?.mistralVibe?.enabled, true);
	assert.equal(sanitizeUserSettings({ version: 1 })?.mistralVibe, undefined);
});

test("default off; enabling trusts the workspace and federates exactly the catalog's models; disabling removes only its trust", { skip: process.platform === "win32" }, async (t) => {
	const { trustFile } = setup(t);
	writeSettings({ version: 1, graph: { enabled: false } });
	assert.equal(mistralVibeEnabled(), false);
	assert.equal(providerKeyPresent("mistral-vibe"), false);
	assert(!modelCatalog().models.some((m) => m.provider === "mistral-vibe"));
	assert.equal(isVibeWorkspaceTrusted(), false);
	assert.equal((await save({ enabled: true })).status, 200);
	assert.equal(isVibeWorkspaceTrusted(), true, "turning Vibe on trusts LearnHarness's workspace");
	assert.ok(existsSync(vibeWorkspaceDir()));
	assert.equal(mistralVibeAvailable(), true);
	const models = modelCatalog().models.filter((m) => m.provider === "mistral-vibe");
	assert.deepEqual(models.map((m) => m.id).sort(), ["mistral-large-4-0", "mistral-medium-latest"]);
	for (const model of models) {
		assert.equal(model.cost, null);
		assert.equal(model.maxTokens, null);
		assert.equal(model.contextWindow, 131_072);
	}
	assert.deepEqual(readSettings()?.graph, { enabled: false }, "unrelated sections survive the section write");
	assert.equal((await save({ enabled: false })).status, 200);
	assert(!modelCatalog().models.some((m) => m.provider === "mistral-vibe"));
	assert.equal(isVibeWorkspaceTrusted(), false, "turning Vibe off removes the trust");
	assert.equal(readFileSync(trustFile, "utf8"), 'trusted = [\n    "/home/u/project",\n]\nuntrusted = []\n', "other entries stay byte for byte");
});

test("enabled with a catalog but no trusted workspace is unavailable", async (t) => {
	setup(t);
	writeSettings({ version: 1, mistralVibe: { enabled: true } });
	assert.equal(isVibeWorkspaceTrusted(), false);
	assert.equal(mistralVibeAvailable(), false, "an untrusted workspace would run Vibe's own prompt");
});

test("enabled without a model catalog is unavailable, with its own refusal wording", async (t) => {
	setup(t, null);
	assert.equal((await save({ enabled: true })).status, 200);
	assert.equal(mistralVibeAvailable(), false);
	assert.equal(providerKeyPresent("mistral-vibe"), false);
	const refusal = providerKeyMissing("mistral-vibe", ["strong"]);
	assert.equal(refusal.error, "Mistral Vibe is unavailable. Enable and set it up in Settings → Providers.");
	assert.equal(isProviderKeyRefusal(refusal.error), true);
});

const request = (headers: Record<string, string> = {}) => new Request("http://localhost:3000/api/mistral-vibe", { headers: { "x-learnharness-mistral-vibe": "1", ...headers } });
const status = { state: "meets-minimum" as const, version: "3.2.2", minimumVersion: "3.2.2", catalog: "ready" as const, modelCount: 2, trust: "trusted" as const };

test("status endpoint: same-origin intent and opt-in are required before any probe", async () => {
	for (const headers of [{ origin: "https://attacker.invalid" }, { "sec-fetch-site": "cross-site" }, { "x-learnharness-mistral-vibe": "" }] as Record<string, string>[]) {
		const response = await mistralVibeInstallationResponse(request(headers), async () => assert.fail("must not probe"), () => true);
		assert.equal(response.status, 403);
	}
	const disabled = await mistralVibeInstallationResponse(request(), async () => assert.fail("must not probe"), () => false);
	assert.equal(disabled.status, 403);
	const ok = await mistralVibeInstallationResponse(request({ origin: "http://localhost:3000" }), async () => status, () => true);
	assert.equal(ok.status, 200);
	assert.equal(ok.headers.get("cache-control"), "no-store");
	assert.deepEqual(await ok.json(), status);
});
