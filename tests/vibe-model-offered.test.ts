/** A turn waits for Vibe's model listing before it fails on a model Vibe has not listed yet (src/agent/mistral-vibe/models.ts). */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { vibeModelUnavailableMessage, vibeModelUnaskableMessage } from "../src/core/contracts/mistral-vibe.ts";
import { AcceptedModels } from "../src/agent/mistral-vibe/accepted-models.ts";
import type { ListAcceptedModels } from "../src/agent/mistral-vibe/acp-service.ts";
import { readVibeCatalog } from "../src/agent/mistral-vibe/catalog.ts";
import { awaitVibeModelOffered, vibeAcceptedModels, vibeModelOffered, vibeModelRefusal } from "../src/agent/mistral-vibe/models.ts";

const NOW = Math.floor(Date.now() / 1000);
const CACHED = { id: "mistral-5-0-flash", label: "Mistral 5 Flash", provider: null, max_context_length: 128_000, parameters: { reasoning: ["low", "high"] }, capabilities: { completion_chat: true, function_calling: true, vision: false } };
const ALIAS = { provider: "mistral-vibe", id: "studio-glm-5-4" };
const LISTED = [{ alias: "studio-glm-5-4", name: "Studio GLM 5.4", modelName: "zai-glm-5-4", thinkingLevels: ["low", "high", "max"] }];

/** A Vibe home whose cache lacks the config.toml alias, like a fresh catalog refresh. */
function vibeHome(t: test.TestContext): void {
	const dir = mkdtempSync(join(tmpdir(), "vibe-offered-test-"));
	const previous = process.env.VIBE_HOME;
	process.env.VIBE_HOME = dir;
	writeFileSync(join(dir, "model_catalog_cache.json"), JSON.stringify({ k: { stored_at_timestamp: NOW, payload: { models: [CACHED] } } }));
	writeFileSync(join(dir, "config.toml"), '[[models]]\nname = "zai-glm-5-4"\nprovider = "mistral-studio"\nalias = "studio-glm-5-4"\n\n[[providers]]\nname = "mistral-studio"\nbackend = "mistral"\n');
	t.after(() => {
		if (previous === undefined) delete process.env.VIBE_HOME;
		else process.env.VIBE_HOME = previous;
		rmSync(dir, { recursive: true, force: true });
	});
}

function probeWith(t: test.TestContext, probe: ListAcceptedModels, options: { maxAgeMs: number; now: () => number } = { maxAgeMs: 10 * 60_000, now: Date.now }): void {
	const original = vibeAcceptedModels.current;
	vibeAcceptedModels.current = new AcceptedModels(probe, options.maxAgeMs, options.now);
	t.after(() => { vibeAcceptedModels.current = original; });
}

test("an aged answer that is being renewed is waited for, not refused on", async (t) => {
	vibeHome(t);
	let clock = 1_000_000;
	let probes = 0;
	let renew: (() => void) | undefined;
	probeWith(t, () => {
		probes++;
		return probes === 1
			? Promise.resolve([{ alias: "other", name: "Other", modelName: "other", thinkingLevels: ["low"] }])
			: new Promise((resolve) => { renew = () => resolve(LISTED); });
	}, { maxAgeMs: 1_000, now: () => clock });
	await awaitVibeModelOffered(ALIAS);
	assert.equal(vibeModelRefusal(ALIAS), vibeModelUnavailableMessage("studio-glm-5-4"), "the fresh answer refuses");
	clock += 1_001;
	vibeAcceptedModels.current.ensure(readVibeCatalog().key!); // the turn's admission renews an aged answer
	assert.equal(probes, 2);
	let done = false;
	const waiting = awaitVibeModelOffered(ALIAS).then(() => { done = true; });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(done, false, "the turn waits for the running renewal instead of refusing on the old answer");
	renew!();
	await waiting;
	assert.equal(vibeModelOffered(ALIAS), true);
});

test("a model the catalog holds is offered at once, without a probe", async (t) => {
	vibeHome(t);
	let probes = 0;
	probeWith(t, async () => { probes++; return []; });
	const spec = { provider: "mistral-vibe", id: "mistral-5-0-flash" };
	assert.equal(vibeModelOffered(spec), true);
	await awaitVibeModelOffered(spec);
	assert.equal(probes, 0);
});

test("a config.toml alias waits for the listing Vibe is still gathering", async (t) => {
	vibeHome(t);
	let list: (() => void) | undefined;
	probeWith(t, () => new Promise((resolve) => { list = () => resolve(LISTED); }));
	assert.equal(vibeModelOffered(ALIAS), false, "not offered before Vibe lists it");
	let done = false;
	const waiting = awaitVibeModelOffered(ALIAS).then(() => { done = true; });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(done, false, "the turn waits for the probe instead of failing");
	list!();
	await waiting;
	assert.equal(vibeModelOffered(ALIAS), true);
});

test("when Vibe's answer leaves the model out, the turn is told which model and why, and Vibe is not asked again", async (t) => {
	vibeHome(t);
	let probes = 0;
	probeWith(t, async () => { probes++; return [{ alias: "other", name: "Other", modelName: "other", thinkingLevels: ["low"] }]; });
	await awaitVibeModelOffered(ALIAS);
	assert.equal(probes, 1);
	assert.equal(vibeModelOffered(ALIAS), false);
	assert.equal(vibeModelRefusal(ALIAS), "Mistral Vibe did not list studio-glm-5-4 among its models. Pick a model Vibe lists in Settings, or use Check again.");
	assert.equal(vibeModelUnavailableMessage("studio-glm-5-4"), vibeModelRefusal(ALIAS));
	await awaitVibeModelOffered(ALIAS);
	assert.equal(probes, 1, "Vibe's answer stands until the catalog, config.toml or the slot changes");
});

test("when Vibe could not be asked, the turn is told that instead, and the next turn asks again", async (t) => {
	vibeHome(t);
	let probes = 0;
	probeWith(t, async () => { probes++; return null; });
	await awaitVibeModelOffered(ALIAS);
	assert.equal(vibeModelRefusal(ALIAS), vibeModelUnaskableMessage("studio-glm-5-4"));
	assert.match(vibeModelRefusal(ALIAS)!, /could not ask Mistral Vibe/);
	await awaitVibeModelOffered(ALIAS);
	assert.equal(probes, 2, "a failed probe has no answer to stand on, so the next turn asks Vibe again");
});

test("every other provider is offered without asking Vibe", async (t) => {
	vibeHome(t);
	let probes = 0;
	probeWith(t, async () => { probes++; return []; });
	const spec = { provider: "openrouter", id: "x" };
	assert.equal(vibeModelOffered(spec), true);
	await awaitVibeModelOffered(spec);
	assert.equal(probes, 0);
});
