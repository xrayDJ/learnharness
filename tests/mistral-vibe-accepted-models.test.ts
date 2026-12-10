/** Which catalog models Vibe will run (src/agent/mistral-vibe/accepted-models.ts, models.ts). */
import assert from "node:assert/strict";
import test from "node:test";

import { AcceptedModels, parseAcceptedModels } from "../src/agent/mistral-vibe/accepted-models.ts";
import { parseVibeCatalog } from "../src/agent/mistral-vibe/catalog.ts";
import { vibeAcceptedModels, vibeModels } from "../src/agent/mistral-vibe/models.ts";

const NOW = 1_800_000_000;
const exportOf = (message: string, outcome = "usage_error") => JSON.stringify({ outcome, error: { message, code: null }, usage: null });
const catalogOf = (ids: string[], key = "file-v1") => ({
	...parseVibeCatalog(JSON.stringify({ k: { stored_at_timestamp: NOW, payload: { models: ids.map((id) => ({
		id, label: id, provider: null, max_context_length: 1000, parameters: { reasoning: ["none"] }, capabilities: { function_calling: true },
	})) } } }), NOW),
	key,
});

test("parses the names from Vibe's unknown-model refusal, and nothing else", () => {
	assert.deepEqual(parseAcceptedModels(exportOf("Unknown model: __probe__. Available: deepseek-v4-1-flash-1017, ds-flash, mistral-large-4-0")),
		["deepseek-v4-1-flash-1017", "ds-flash", "mistral-large-4-0"]);
	assert.equal(parseAcceptedModels(exportOf("Unknown model: x. Available: a", "finished")), null);
	assert.equal(parseAcceptedModels(exportOf("Unauthorized")), null);
	assert.equal(parseAcceptedModels(exportOf("Unknown model: x. Available: ")), null);
	assert.equal(parseAcceptedModels("{"), null);
});

test("until a probe succeeds every cached model is offered; then only Mistral-hosted names Vibe accepts", async (t) => {
	const previous = vibeAcceptedModels.current;
	t.after(() => { vibeAcceptedModels.current = previous; });
	let probes = 0;
	let answer: string[] | null = null;
	vibeAcceptedModels.current = new AcceptedModels(async () => { probes++; return answer; });
	const catalog = catalogOf(["mistral-large-4-0", "mistral-medium-latest", "zai-glm-5-3"]);

	assert.deepEqual(vibeModels({}, catalog).map((m) => m.id), ["mistral-large-4-0", "mistral-medium-latest", "zai-glm-5-3"]);
	assert.equal(probes, 0, "listing alone never spawns");

	vibeModels({ probe: true }, catalog);
	await vibeAcceptedModels.current.refresh(catalog.key);
	assert.equal(probes, 1, "a failed probe changes nothing");
	assert.equal(vibeModels({}, catalog).length, 3);

	answer = ["mistral-large-4-0", "zai-glm-5-3", "ds-flash"];
	await vibeAcceptedModels.current.refresh(catalog.key);
	assert.deepEqual(vibeModels({}, catalog).map((m) => m.id), ["mistral-large-4-0", "zai-glm-5-3"], "hidden catalog entries drop; custom aliases never appear");
	vibeModels({ probe: true }, catalog);
	assert.equal(probes, 2, "a known answer is reused for the same catalog file");

	const changed = { ...catalog, key: "file-v2" };
	assert.equal(vibeModels({}, changed).length, 3, "a changed catalog file is not filtered by an old answer");
});

test("concurrent probes for one catalog version share one process", async () => {
	let probes = 0;
	let release!: () => void;
	const accepted = new AcceptedModels(() => new Promise((resolve) => { probes++; release = () => resolve(["a"]); }));
	accepted.ensure("k");
	accepted.ensure("k");
	const refresh = accepted.refresh("k");
	release();
	await refresh;
	assert.equal(probes, 1);
	assert.deepEqual([...accepted.get("k")!], ["a"]);
});
