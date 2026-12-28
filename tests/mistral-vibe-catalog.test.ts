/** Mistral Vibe model catalog (src/agent/mistral-vibe/catalog.ts) and provider wiring. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";

import { VIBE_CATALOG_TTL_SECONDS, VIBE_UNLISTED_MODEL_CONTEXT_WINDOW, parseVibeCatalog, readVibeCatalog, toListedVibeModel, toThinkingLevelMap, vibeCatalogPath, vibeConfigPath, vibeHome } from "../src/agent/mistral-vibe/catalog.ts";
import { createMistralVibeProvider } from "../src/agent/mistral-vibe/provider.ts";
import { toVibeThinking } from "../src/agent/mistral-vibe/cli-config.ts";

const NOW = 1_800_000_000;
const model = (id: string, extra: Record<string, unknown> = {}) => ({
	id, label: `Label ${id}`, provider: null, max_context_length: 262_144,
	parameters: { reasoning: ["none", "high"] }, capabilities: { completion_chat: true, function_calling: true, vision: true }, ...extra,
});
const cache = (entries: Record<string, { stored_at_timestamp: number; models: unknown[] }>) => JSON.stringify(Object.fromEntries(
	Object.entries(entries).map(([key, { stored_at_timestamp, models }]) => [key, { stored_at_timestamp, payload: { models } }]),
));

test("keeps only Mistral-served chat models from the freshest unexpired credential entry", () => {
	const catalog = parseVibeCatalog(cache({
		older: { stored_at_timestamp: NOW - 100, models: [model("old-model")] },
		newer: { stored_at_timestamp: NOW - 10, models: [
			model("mistral-medium-latest"),
			model("routed", { provider: "openrouter" }),
			model("explicit", { provider: "mistral" }),
			model("no-tools", { capabilities: { function_calling: false } }),
			model("no-context", { max_context_length: 0 }),
			model("mistral-medium-latest"),
			{ label: "no id" },
		] },
	}), NOW);
	assert.equal(catalog.state, "ready");
	assert.deepEqual(catalog.models.map((m) => m.id), ["mistral-medium-latest", "explicit"]);
	const [medium] = catalog.models;
	assert.equal(medium!.provider, "mistral-vibe");
	assert.equal(medium!.api, "mistral-vibe-cli");
	assert.equal(medium!.name, "Label mistral-medium-latest");
	assert.equal(medium!.contextWindow, 262_144);
	assert.deepEqual(medium!.input, ["text", "image"]);
});

test("vision and reasoning come from the catalog entry", () => {
	const { models } = parseVibeCatalog(cache({ k: { stored_at_timestamp: NOW, models: [
		model("text-only", { capabilities: { vision: false } }),
		model("no-thinking", { parameters: { reasoning: ["none"] } }),
		model("levels", { parameters: { reasoning: ["low", "medium", "high"] } }),
	] } }), NOW);
	const [textOnly, noThinking, levels] = models;
	assert.deepEqual(textOnly!.input, ["text"]);
	assert.equal(noThinking!.reasoning, false);
	assert.deepEqual(getSupportedThinkingLevels(noThinking!), ["off"]);
	assert.deepEqual(getSupportedThinkingLevels(levels!), ["low", "medium", "high"]);
	assert.deepEqual(getSupportedThinkingLevels(textOnly!), ["off", "high"]);
});

test("thinking levels map to Vibe's --thinking values; unset is off only when the model can turn it off", () => {
	assert.deepEqual(toThinkingLevelMap(["none", "low", "high", "max"]), { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" });
	assert.deepEqual(toThinkingLevelMap(["off", "low", "high", "max"]), { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" }, "Vibe's own level names read the same");
	const [canOff, cannotOff] = parseVibeCatalog(cache({ k: { stored_at_timestamp: NOW, models: [
		model("a", { parameters: { reasoning: ["none", "high"] } }),
		model("b", { parameters: { reasoning: ["low", "high"] } }),
	] } }), NOW).models;
	assert.equal(toVibeThinking(canOff!, undefined), "off");
	assert.equal(toVibeThinking(canOff!, "high"), "high");
	assert.equal(toVibeThinking(cannotOff!, undefined), undefined);
	assert.equal(toVibeThinking(cannotOff!, "medium"), undefined, "an unlisted level leaves Vibe's default");
});

test("a model Vibe lists without a catalog entry takes Vibe's name and levels, passes images through, and gets the window Mistral documents, else what Vibe assumes", () => {
	const glm = toListedVibeModel({ alias: "glm-5-4", name: "glm-5-4", modelName: "zai-glm-5-4", thinkingLevels: ["low", "high", "max"] });
	assert.equal(glm.id, "glm-5-4");
	assert.equal(glm.name, "glm-5-4");
	assert.equal(glm.provider, "mistral-vibe");
	assert.deepEqual(glm.input, ["text", "image"]);
	assert.equal(glm.contextWindow, 1_048_576, "docs.mistral.ai/models/zai-glm-5-4 states a 1M context");
	assert.equal(glm.maxTokens, 32_768);
	assert.deepEqual(getSupportedThinkingLevels(glm), ["low", "high", "max"]);
	assert.equal(toVibeThinking(glm, "max"), "max");
	assert.equal(toVibeThinking(glm, undefined), undefined, "the model lists no off level, so none is sent");

	const other = toListedVibeModel({ alias: "ds-flash", name: "DeepSeek V4.1 Flash", modelName: "deepseek/deepseek-v4.1-flash", thinkingLevels: ["off", "low", "high"] });
	assert.equal(other.contextWindow, VIBE_UNLISTED_MODEL_CONTEXT_WINDOW, "no documented window: what Vibe assumes for a model it does not know");
	assert.equal(toVibeThinking(other, undefined), "off");
	const odd = toListedVibeModel({ alias: "odd", name: "odd", modelName: "constructor", thinkingLevels: [] });
	assert.equal(odd.contextWindow, VIBE_UNLISTED_MODEL_CONTEXT_WINDOW, "a model name is looked up, never read off Object.prototype");

	const mute = toListedVibeModel({ alias: "plain", name: "plain", modelName: "plain", thinkingLevels: [] });
	assert.equal(mute.reasoning, false, "no levels reported: LearnHarness sends none and Vibe applies its own default");
	assert.equal(toVibeThinking(mute, "high"), undefined);
});

test("expired, empty and corrupt caches yield no models and say why", () => {
	assert.deepEqual(parseVibeCatalog(cache({ k: { stored_at_timestamp: NOW - VIBE_CATALOG_TTL_SECONDS - 1, models: [model("x")] } }), NOW), { state: "expired", models: [] });
	assert.deepEqual(parseVibeCatalog("{}", NOW), { state: "unreadable", models: [] });
	assert.deepEqual(parseVibeCatalog("not json", NOW), { state: "unreadable", models: [] });
	assert.deepEqual(parseVibeCatalog("[]", NOW), { state: "unreadable", models: [] });
});

test("reads the cache file read-only and reports a missing one", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "vibe-catalog-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "model_catalog_cache.json");
	const config = join(dir, "config.toml");
	const read = () => readVibeCatalog(file, NOW * 1000, config);
	assert.deepEqual(read(), { state: "missing", models: [] });
	writeFileSync(file, cache({ k: { stored_at_timestamp: NOW, models: [model("m1")] } }));
	assert.deepEqual(read().models.map((m) => m.id), ["m1"]);
	writeFileSync(file, cache({ k: { stored_at_timestamp: NOW, models: [model("m1"), model("m22")] } }));
	assert.deepEqual(read().models.map((m) => m.id), ["m1", "m22"], "a changed file is re-read");
});

test("the catalog key follows the cache's model ids and config.toml's contents, not their timestamps", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "vibe-catalog-key-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "model_catalog_cache.json");
	const config = join(dir, "config.toml");
	const key = () => readVibeCatalog(file, NOW * 1000, config).key;
	writeFileSync(file, cache({ k: { stored_at_timestamp: NOW, models: [model("m1")] } }));
	const first = key();
	assert.equal(key(), first);
	writeFileSync(config, 'active_model = "m1"\n');
	const second = key();
	assert.notEqual(second, first, "a config.toml change is a new key");
	writeFileSync(file, cache({ k: { stored_at_timestamp: NOW + 1, models: [model("m1")] } }));
	assert.equal(key(), second, "a cache rewrite that lists the same models keeps the key");
	writeFileSync(config, 'active_model = "m1"\n');
	assert.equal(key(), second, "a rewritten but unchanged config.toml keeps the key");
	writeFileSync(file, cache({ k: { stored_at_timestamp: NOW, models: [model("m1"), model("m2")] } }));
	assert.notEqual(key(), second, "a changed model list is a new key");
});

test("the cache lives in $VIBE_HOME, else ~/.vibe, like Vibe's get_vibe_home()", () => {
	const env = (value: Record<string, string>) => value as NodeJS.ProcessEnv;
	assert.equal(vibeHome(env({}), "/home/u"), "/home/u/.vibe");
	assert.equal(vibeHome(env({ VIBE_HOME: "/srv/vibe" }), "/home/u"), "/srv/vibe");
	assert.equal(vibeHome(env({ VIBE_HOME: "~/alt" }), "/home/u"), "/home/u/alt");
	assert.equal(vibeCatalogPath(env({}), "/home/u"), "/home/u/.vibe/model_catalog_cache.json");
	assert.equal(vibeConfigPath(env({ VIBE_HOME: "/srv/vibe" }), "/home/u"), "/srv/vibe/config.toml");
});

test("the provider lists the catalog's current models on every read", () => {
	let ids = ["a"];
	const provider = createMistralVibeProvider(() => { throw new Error("not streamed"); },
		() => parseVibeCatalog(cache({ k: { stored_at_timestamp: NOW, models: ids.map((id) => model(id)) } }), NOW).models);
	assert.equal(provider.id, "mistral-vibe");
	assert.deepEqual(provider.getModels().map((m) => m.id), ["a"]);
	ids = ["a", "b"];
	assert.deepEqual(provider.getModels().map((m) => m.id), ["a", "b"]);
});
