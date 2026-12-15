/** Which models Vibe lists and LearnHarness offers (src/agent/mistral-vibe/accepted-models.ts, models.ts). */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { AcceptedModels } from "../src/agent/mistral-vibe/accepted-models.ts";
import { parseVibeCatalog, type VibeListModel } from "../src/agent/mistral-vibe/catalog.ts";
import { vibeAcceptedModels, vibeModels } from "../src/agent/mistral-vibe/models.ts";

const NOW = 1_800_000_000;
const catalogOf = (ids: string[], key = "files-v1") => ({
	...parseVibeCatalog(JSON.stringify({ k: { stored_at_timestamp: NOW, payload: { models: ids.map((id) => ({
		id, label: id, provider: null, max_context_length: 1000, parameters: { reasoning: ["none"] }, capabilities: { function_calling: true },
	})) } } }), NOW),
	key,
});
/** One model as the probe reads it from Vibe's `model` option. */
const listed = (alias: string, extra: Partial<VibeListModel> = {}): VibeListModel => ({ alias, name: alias, modelName: alias, thinkingLevels: ["off", "high"], ...extra });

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
	assert.deepEqual(await listVibeAcceptedModels(() => { throw new VibeVersionRefusedError("Mistral Vibe 3.3.0 isn't supported (supported: 3.2.3)."); }), []);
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
