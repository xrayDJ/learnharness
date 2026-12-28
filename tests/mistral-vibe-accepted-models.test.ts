/** Which models Vibe lists and LearnHarness offers (src/agent/mistral-vibe/accepted-models.ts, models.ts). */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { ACCEPTED_MODELS_MAX_AGE_MS, AcceptedModels } from "../src/agent/mistral-vibe/accepted-models.ts";
import { VIBE_UNLISTED_MODEL_CONTEXT_WINDOW, parseVibeCatalog, readVibeModelRoutes, type VibeCatalog, type VibeListModel, type VibeModelRoutes } from "../src/agent/mistral-vibe/catalog.ts";
import { offeredModels, vibeAcceptedModels, vibeModels } from "../src/agent/mistral-vibe/models.ts";

const NOW = 1_800_000_000;
const catalogOf = (ids: string[], key = "files-v1") => ({
	...parseVibeCatalog(JSON.stringify({ k: { stored_at_timestamp: NOW, payload: { models: ids.map((id) => ({
		id, label: id, provider: null, max_context_length: 1000, parameters: { reasoning: ["none"] }, capabilities: { function_calling: true },
	})) } } }), NOW),
	key,
});
/** One model as the probe reads it from Vibe's `model` option. */
const listed = (alias: string, extra: Partial<VibeListModel> = {}): VibeListModel => ({ alias, name: alias, modelName: alias, thinkingLevels: ["off", "high"], ...extra });
/** A catalog whose entries state what the tests need; `catalogOf` covers the plain case. */
const catalogEntries = (entries: { id: string; context: number; vision?: boolean; reasoning?: string[] }[], key = "files-v1") => ({
	...parseVibeCatalog(JSON.stringify({ k: { stored_at_timestamp: NOW, payload: { models: entries.map(({ id, context, vision, reasoning }) => ({
		id, label: `Label ${id}`, provider: null, max_context_length: context,
		parameters: { reasoning: reasoning ?? ["none"] }, capabilities: { function_calling: true, vision: vision === true },
	})) } } }), NOW),
	key,
});
/** A fresh config.toml holding `text`, or no file at all; the directory goes away after the test. */
const tempConfig = (t: TestContext, text?: string): string => {
	const dir = mkdtempSync(join(tmpdir(), "vibe-model-routes-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "config.toml");
	if (text !== undefined) writeFileSync(file, text);
	return file;
};
/** What LearnHarness keeps of each offered model, in order. */
const offeredFacts = (catalog: VibeCatalog, models: VibeListModel[], routes: VibeModelRoutes) =>
	offeredModels(catalog, new Map(models.map((model) => [model.alias, model])), routes)
		.map(({ id, name, contextWindow, input, reasoning }) => ({ id, name, contextWindow, input, reasoning }));

test("until a probe succeeds every cached model is offered; then exactly what Vibe listed, with a model for each name the cache lacks", async (t) => {
	const previous = vibeAcceptedModels.current;
	t.after(() => { vibeAcceptedModels.current = previous; });
	let probes = 0;
	let answer: VibeListModel[] | null = null;
	vibeAcceptedModels.current = new AcceptedModels(async () => { probes++; return answer; });
	const catalog = catalogOf(["mistral-large-4-0", "mistral-medium-latest", "zai-glm-5-3"]);

	assert.deepEqual(vibeModels({}, catalog).map((m) => m.id), ["mistral-large-4-0", "mistral-medium-latest", "zai-glm-5-3"]);
	assert.equal(probes, 0, "listing alone never spawns");

	vibeModels({ probe: true }, catalog);
	await vibeAcceptedModels.current.refresh(catalog.key);
	assert.equal(probes, 1, "a failed probe changes nothing");
	assert.equal(vibeModels({}, catalog).length, 3);

	answer = [listed("mistral-large-4-0"), listed("zai-glm-5-3"), listed("glm-5-4", { name: "GLM 5.4", modelName: "zai-glm-5-4", thinkingLevels: ["low", "high", "max"] })];
	await vibeAcceptedModels.current.refresh(catalog.key);
	const offered = vibeModels({}, catalog);
	assert.deepEqual(offered.map((m) => m.id), ["mistral-large-4-0", "zai-glm-5-3", "glm-5-4"], "a cached model Vibe hides drops; a name the cache lacks follows the cached ones");
	assert.equal(offered[2]!.name, "GLM 5.4");
	vibeModels({ probe: true }, catalog);
	assert.equal(probes, 2, "a known answer is reused for the same catalog and config files");

	const changed = { ...catalog, key: "files-v2" };
	assert.equal(vibeModels({}, changed).length, 3, "changed files are not filtered by an old answer");
});

test("concurrent probes for one catalog version share one process", async () => {
	let probes = 0;
	let release!: () => void;
	const accepted = new AcceptedModels(() => new Promise((resolve) => { probes++; release = () => resolve([listed("a")]); }));
	accepted.ensure("k");
	accepted.ensure("k");
	const refresh = accepted.refresh("k");
	release();
	await refresh;
	assert.equal(probes, 1);
	assert.deepEqual([...accepted.get("k")!.keys()], ["a"]);
});

test("a Vibe version that never runs here lists no models, so none are offered; a failed check stays unknown", async () => {
	const { listVibeAcceptedModels } = await import("../src/agent/mistral-vibe/acp-service.ts");
	const { VibeLaunchError, VibeVersionRefusedError } = await import("../src/agent/mistral-vibe/launch.ts");
	assert.deepEqual(await listVibeAcceptedModels(() => { throw new VibeVersionRefusedError("Mistral Vibe 3.3.0 isn't supported (supported: 3.2.9)."); }), []);
	assert.equal(await listVibeAcceptedModels(() => { throw new VibeLaunchError("Mistral Vibe's version could not be checked."); }), null);
	const accepted = new AcceptedModels(async () => []);
	await accepted.refresh("k");
	assert.equal(accepted.get("k")?.size, 0);
});

test("the probe reads each model Vibe lists with the name it shows, the model name it sends and its thinking levels", async () => {
	const { listVibeAcceptedModels } = await import("../src/agent/mistral-vibe/acp-service.ts");
	const fake = fileURLToPath(new URL("./fixtures/mistral-vibe/fake-vibe-acp.mjs", import.meta.url));
	const models = await listVibeAcceptedModels(() => spawn(process.execPath, [fake], {
		env: { ...process.env, FAKE_VIBE_MODELS: JSON.stringify(["mistral-large-4-0", { alias: "glm-5-4", name: "GLM 5.4", model: "zai-glm-5-4", thinkingLevels: ["low", "high", "max"] }]) },
		stdio: "pipe",
	}));
	assert.deepEqual(models, [
		{ alias: "mistral-large-4-0", name: "mistral-large-4-0", modelName: "", thinkingLevels: [] },
		{ alias: "glm-5-4", name: "GLM 5.4", modelName: "zai-glm-5-4", thinkingLevels: ["low", "high", "max"] },
	]);
});

test("a Mistral-served model takes the catalog's entry for the name it sends, under the alias LearnHarness keeps", (t) => {
	const config = tempConfig(t, `[[providers]]
name = "mistral"
backend = "mistral"

[[models]]
alias = "studio-x"
name = "catalog-x"
provider = "mistral"
`);
	const catalog = catalogEntries([{ id: "catalog-x", context: 200_000, vision: false, reasoning: ["none", "high"] }]);
	const [studio] = offeredFacts(catalog, [listed("studio-x", { name: "Studio X", modelName: "catalog-x" })], readVibeModelRoutes(config));
	assert.equal(studio!.id, "studio-x");
	assert.equal(studio!.name, "Label catalog-x", "the catalog entry's name, which the alias does not hide");
	assert.equal(studio!.contextWindow, 200_000);
	assert.deepEqual(studio!.input, ["text"]);
	assert.equal(studio!.reasoning, true);
});

test("on a Mistral route the catalog entry for the name Vibe sends wins over the alias, which is only the fallback", (t) => {
	const config = tempConfig(t, `[[providers]]
name = "mistral"
backend = "mistral"

[[models]]
alias = "studio-a"
name = "catalog-b"
provider = "mistral"
`);
	const catalog = catalogEntries([
		{ id: "studio-a", context: 100_000, vision: false },
		{ id: "catalog-b", context: 200_000, vision: true },
	]);
	const routes = readVibeModelRoutes(config);

	const named = offeredFacts(catalog, [listed("studio-a", { name: "Studio A", modelName: "catalog-b" })], routes);
	assert.deepEqual(named.map((model) => model.id), ["studio-a"], "studio-a's own entry is not offered on its own");
	assert.equal(named[0]!.contextWindow, 200_000, "the facts of the entry the model name selects");
	assert.equal(named[0]!.name, "Label catalog-b");
	assert.deepEqual(named[0]!.input, ["text", "image"]);

	const byAlias = offeredFacts(catalog, [listed("studio-a", { name: "Studio A", modelName: "mistral-unknown" })], routes);
	assert.equal(byAlias[0]!.contextWindow, 100_000, "with no entry for the name it sends, the alias's entry applies");
	assert.equal(byAlias[0]!.name, "Label studio-a");

	const selected = offeredFacts(catalog, [
		listed("studio-a", { name: "Studio A", modelName: "catalog-b" }),
		listed("studio-d", { name: "Studio D", modelName: "studio-a" }),
	], routes);
	assert.deepEqual(selected.map((model) => model.id), ["studio-a", "studio-d"]);
	assert.equal(selected[0]!.contextWindow, 200_000);
	assert.equal(selected[1]!.contextWindow, 100_000, "another listed alias that sends studio-a offers that entry");
});

test("a models entry that names no provider is on Vibe's default Mistral route and is matched by name", (t) => {
	const config = tempConfig(t, `[[models]]
alias = "studio-x"
name = "catalog-x"
`);
	const catalog = catalogEntries([{ id: "catalog-x", context: 200_000, vision: false }]);
	const [studio] = offeredFacts(catalog, [listed("studio-x", { name: "Studio X", modelName: "catalog-x" })], readVibeModelRoutes(config));
	assert.equal(studio!.id, "studio-x");
	assert.equal(studio!.contextWindow, 200_000);
	assert.deepEqual(studio!.input, ["text"]);
});

test("a model routed to another backend keeps Vibe's own facts even when its name is a catalog id", (t) => {
	const config = tempConfig(t, `[[providers]]
name = "gateway"
backend = "generic"

[[models]]
alias = "studio-x"
name = "catalog-x"
provider = "gateway"
`);
	const catalog = catalogEntries([{ id: "catalog-x", context: 200_000, vision: false }]);
	const [studio] = offeredFacts(catalog, [listed("studio-x", { name: "Studio X", modelName: "catalog-x" })], readVibeModelRoutes(config));
	assert.equal(studio!.id, "studio-x");
	assert.equal(studio!.name, "Studio X");
	assert.equal(studio!.contextWindow, VIBE_UNLISTED_MODEL_CONTEXT_WINDOW);
	assert.deepEqual(studio!.input, ["text", "image"]);
});

test("a provider with no backend key is not Mistral-served, so alias matching stays", (t) => {
	const config = tempConfig(t, `[[providers]]
name = "gateway"

[[models]]
alias = "studio-x"
name = "catalog-x"
provider = "gateway"
`);
	const catalog = catalogEntries([{ id: "catalog-x", context: 200_000, vision: false }]);
	const [studio] = offeredFacts(catalog, [listed("studio-x", { name: "Studio X", modelName: "catalog-x" })], readVibeModelRoutes(config));
	assert.equal(studio!.id, "studio-x");
	assert.equal(studio!.name, "Studio X");
	assert.equal(studio!.contextWindow, VIBE_UNLISTED_MODEL_CONTEXT_WINDOW);
	assert.deepEqual(studio!.input, ["text", "image"]);
});

test("a listed model with no models entry at all is on Vibe's default route and is matched by name", (t) => {
	const config = tempConfig(t, `[[providers]]
name = "gateway"
backend = "generic"

[[models]]
alias = "other-x"
name = "catalog-y"
provider = "gateway"
`);
	const catalog = catalogEntries([{ id: "catalog-x", context: 200_000, vision: false }]);
	const [studio] = offeredFacts(catalog, [listed("studio-x", { modelName: "catalog-x" })], readVibeModelRoutes(config));
	assert.equal(studio!.id, "studio-x");
	assert.equal(studio!.contextWindow, 200_000);
	assert.deepEqual(studio!.input, ["text"]);
});

test("a missing or unparsable config.toml leaves today's alias matching", (t) => {
	const missing = tempConfig(t);
	const broken = tempConfig(t, "[[models]\nalias = \"catalog-x\"\n");
	const catalog = catalogOf(["mistral-large-4-0", "catalog-x"]);
	const models = [listed("mistral-large-4-0"), listed("glm-5-4", { name: "GLM 5.4", modelName: "zai-glm-5-4", thinkingLevels: ["low", "high", "max"] })];
	const today = [
		{ id: "mistral-large-4-0", name: "mistral-large-4-0", contextWindow: 1_000, input: ["text"], reasoning: false },
		{ id: "glm-5-4", name: "GLM 5.4", contextWindow: 1_048_576, input: ["text", "image"], reasoning: true },
	];
	assert.deepEqual(offeredFacts(catalog, models, readVibeModelRoutes(missing)), today);
	assert.deepEqual(offeredFacts(catalog, models, readVibeModelRoutes(broken)), today, "a config.toml that does not parse says nothing either");
});

test("a config.toml that cannot be read or parsed is not Mistral-served, so the catalog id for the name Vibe sends wins nothing", (t) => {
	const missing = tempConfig(t);
	const broken = tempConfig(t, "[[models]\nalias = \"catalog-x\"\n");
	const catalog = catalogOf(["mistral-large-4-0", "catalog-x"]);
	const models = [listed("glm-5-4", { name: "GLM 5.4", modelName: "catalog-x" })];
	const fallback = [{ id: "glm-5-4", name: "GLM 5.4", contextWindow: VIBE_UNLISTED_MODEL_CONTEXT_WINDOW, input: ["text", "image"], reasoning: true }];
	assert.equal(readVibeModelRoutes(missing).mistralServed("glm-5-4"), false, "no config.toml at all");
	assert.deepEqual(offeredFacts(catalog, models, readVibeModelRoutes(missing)), fallback, "no name match, so Vibe's own facts");
	assert.equal(readVibeModelRoutes(broken).mistralServed("glm-5-4"), false, "a config.toml that does not parse");
	assert.deepEqual(offeredFacts(catalog, models, readVibeModelRoutes(broken)), fallback, "no name match, so Vibe's own facts");
});

test("readVibeModelRoutes: only a models entry naming a provider with another backend takes a model off Mistral's route", (t) => {
	const config = tempConfig(t, `[[providers]]
name = "hosted"
backend = "mistral"

[[providers]]
name = "gateway"
backend = "generic"

[[providers]]
name = "pinned"

[[models]]
alias = "hosted-x"
name = "catalog-x"
provider = "hosted"

[[models]]
alias = "gateway-x"
name = "catalog-x"
provider = "gateway"

[[models]]
alias = "pinned-x"
name = "catalog-x"
provider = "pinned"

[[models]]
alias = "default-x"
name = "catalog-x"
`);
	const routes = readVibeModelRoutes(config);
	assert.equal(routes.mistralServed("hosted-x"), true, "a provider with Vibe's Mistral backend");
	assert.equal(routes.mistralServed("gateway-x"), false, "a provider with another backend");
	assert.equal(routes.mistralServed("pinned-x"), false, "a provider with no backend key");
	assert.equal(routes.mistralServed("default-x"), true, "a models entry that names no provider");
	assert.equal(routes.mistralServed("unlisted-x"), true, "no models entry at all");
});

test("Vibe's answer stays in force until a newer one replaces it; its age only decides when Vibe is asked again", async () => {
	let clock = 1_000_000;
	let probes = 0;
	let release: (() => void) | undefined;
	const listedModel = (alias: string): VibeListModel => ({ alias, name: alias, modelName: alias, thinkingLevels: [] });
	const accepted = new AcceptedModels(() => new Promise((resolve) => { probes++; release = () => resolve([listedModel("a")]); }), ACCEPTED_MODELS_MAX_AGE_MS, () => clock);
	accepted.ensure("key");
	assert.equal(probes, 1, "no answer yet: Vibe is asked");
	release!();
	await accepted.refresh("key");
	assert.deepEqual([...accepted.get("key")!.keys()], ["a"]);
	clock += ACCEPTED_MODELS_MAX_AGE_MS - 1;
	accepted.ensure("key");
	assert.equal(probes, 1, "a fresh answer is not asked again");
	clock += 2;
	accepted.ensure("key");
	assert.equal(probes, 2, "an aged answer is asked again in the background");
	assert.deepEqual([...accepted.get("key")!.keys()], ["a"], "and keeps answering until the new one arrives");
	release!();
	await accepted.refresh("key");
	assert.equal(accepted.get("other"), undefined, "another catalog version has no answer");
});

test("a late probe for an old catalog version never displaces the answer of the current one", async () => {
	const listedModel = (alias: string): VibeListModel => ({ alias, name: alias, modelName: alias, thinkingLevels: [] });
	let pending: ((models: VibeListModel[]) => void)[] = [];
	const model = new AcceptedModels((): Promise<VibeListModel[]> => new Promise((resolve) => { pending = [...pending, (list) => resolve(list)]; }));
	const old = model.refresh("old");
	const current = model.refresh("current");
	assert.equal(pending.length, 2);
	pending[1]!([listedModel("fresh")]);
	await current;
	assert.deepEqual([...model.get("current")!.keys()], ["fresh"]);
	pending[0]!([listedModel("stale")]);
	await old;
	assert.deepEqual([...model.get("current")!.keys()], ["fresh"], "the current answer survives the late old probe");
	assert.deepEqual([...model.get("old")!.keys()], ["stale"], "the old version's answer is kept under its own key");
});
