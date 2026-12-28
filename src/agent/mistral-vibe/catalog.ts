import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { parse as parseToml } from "smol-toml";

import type { MistralVibeCatalogState } from "../../core/contracts/mistral-vibe.ts";
import { MISTRAL_VIBE_API, MISTRAL_VIBE_PROVIDER } from "./constants.ts";

/** Vibe's own TTL for `model_catalog_cache.json` (MODEL_CATALOG_CACHE_TTL_SECONDS). */
export const VIBE_CATALOG_TTL_SECONDS = 30 * 24 * 60 * 60;

/** LearnHarness never sends more than this per response through Vibe; the catalog has no output limit. */
const PLACEHOLDER_MAX_TOKENS = 32_768;

export interface VibeCatalog {
	state: MistralVibeCatalogState;
	models: Model<Api>[];
	/** What a probe of Vibe's model list depends on: the cache file's path and model ids, and config.toml's path and
	 *  contents. Vibe rewrites its cache periodically; a rewrite that lists the same models keeps the key, so the
	 *  answer Vibe gave stays in force. Absent when there is no cache file. */
	key?: string;
}

/** Same rule as Vibe's get_vibe_home(): $VIBE_HOME, else ~/.vibe. */
export function vibeHome(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
	const configured = env.VIBE_HOME;
	if (!configured) return path.join(homeDir, ".vibe");
	return path.resolve(configured.startsWith("~") ? path.join(homeDir, configured.slice(1)) : configured);
}

export function vibeCatalogPath(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
	return path.join(vibeHome(env, homeDir), "model_catalog_cache.json");
}

/** Vibe's own settings, whose `[[models]]` decide which models it lists. */
export function vibeConfigPath(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
	return path.join(vibeHome(env, homeDir), "config.toml");
}

/** Which of the models Vibe lists it sends to Mistral's API itself. */
export interface VibeModelRoutes {
	mistralServed(alias: string): boolean;
}

type TomlTable = Record<string, unknown>;

function tomlTables(value: unknown): TomlTable[] {
	if (!Array.isArray(value)) return [];
	return value.filter((table): table is TomlTable => !!table && typeof table === "object" && !Array.isArray(table));
}

/** Vibe's `[[models]]` and `[[providers]]`: a listed model is on Mistral's route unless its entry names a provider
 *  with another backend, or one with no backend at all. A model with no entry takes Vibe's default route; an
 *  unreadable config.toml says nothing, so no model is taken to be on Mistral's route and only its alias counts. */
export function readVibeModelRoutes(configFile: string = vibeConfigPath()): VibeModelRoutes {
	let config: unknown;
	try { config = parseToml(fs.readFileSync(/* turbopackIgnore: true */ configFile, "utf8")); } catch { return { mistralServed: () => false }; }
	const doc = config && typeof config === "object" ? config as TomlTable : {};
	const backends = new Map<string, unknown>();
	for (const provider of tomlTables(doc.providers)) {
		if (typeof provider.name === "string") backends.set(provider.name, provider.backend);
	}
	const providers = new Map<string, unknown>();
	for (const model of tomlTables(doc.models)) {
		if (typeof model.alias === "string") providers.set(model.alias, model.provider);
	}
	return {
		mistralServed(alias) {
			if (!providers.has(alias)) return true;
			const provider = providers.get(alias);
			if (typeof provider !== "string") return true;
			return backends.get(provider) === "mistral";
		},
	};
}

type CatalogEntry = {
	id?: unknown;
	label?: unknown;
	provider?: unknown;
	max_context_length?: unknown;
	parameters?: { reasoning?: unknown } | null;
	capabilities?: { completion_chat?: unknown; function_calling?: unknown; vision?: unknown } | null;
};

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Reasoning wire values → pi levels. Off is "none" in the catalog and "off" among Vibe's own level names; a level
 *  the model does not list is unsupported. */
export function toThinkingLevelMap(reasoning: readonly string[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = { off: reasoning.includes("none") || reasoning.includes("off") ? "off" : null };
	for (const level of THINKING_LEVELS) map[level] = reasoning.includes(level) ? level : null;
	return map;
}

/** A model Vibe lists in its `model` option that its catalog cache does not describe (one added to config.toml). */
export interface VibeListModel {
	/** The name Vibe selects the model by: the `model` option's value. */
	alias: string;
	/** The name Vibe shows for it. */
	name: string;
	/** The name Vibe sends the provider (the option's description). */
	modelName: string;
	/** Vibe's own thinking level names for the model; empty when Vibe reported none. */
	thinkingLevels: string[];
}

/** Vibe 3.2.9's own assumption for a model neither its catalog nor its known-model table knows
 *  (DEFAULT_CONTEXT_WINDOW): what LearnHarness assumes when it has nothing better. */
export const VIBE_UNLISTED_MODEL_CONTEXT_WINDOW = 262_144;

/** The context windows Mistral's API documentation states (docs.mistral.ai/models/<model name>) for models its
 *  catalog may not list yet. Its "1M" is 1,048,576, the size the catalog reports. */
export const DOCUMENTED_CONTEXT_WINDOWS: ReadonlyMap<string, number> = new Map([["zai-glm-5-4", 1_048_576]]);

/** One Vibe-run model: Pi-required placeholders, not prices, since Vibe's own auth decides charges. */
function toModel(fields: { id: string; name: string; images: boolean; reasoning: string[]; context: number }): Model<Api> {
	const thinks = fields.reasoning.some((value) => value !== "none" && value !== "off");
	return {
		id: fields.id,
		name: fields.name,
		api: MISTRAL_VIBE_API,
		provider: MISTRAL_VIBE_PROVIDER,
		baseUrl: "",
		input: fields.images ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: thinks,
		...(thinks ? { thinkingLevelMap: toThinkingLevelMap(fields.reasoning) } : {}),
		contextWindow: fields.context,
		maxTokens: Math.min(PLACEHOLDER_MAX_TOKENS, fields.context),
	};
}

/** One Mistral-served catalog entry as a pi model, or null when it cannot drive a LearnHarness turn. */
export function toVibeModel(entry: CatalogEntry): Model<Api> | null {
	if (typeof entry.id !== "string" || !entry.id.trim()) return null;
	// Only models the Mistral API serves: a third-party `provider` is not Mistral-hosted.
	if (entry.provider !== null && entry.provider !== undefined && entry.provider !== "mistral") return null;
	if (entry.capabilities?.completion_chat === false || entry.capabilities?.function_calling === false) return null;
	const context = entry.max_context_length;
	if (typeof context !== "number" || !Number.isSafeInteger(context) || context <= 0) return null;
	const rawReasoning = entry.parameters?.reasoning;
	const reasoning = Array.isArray(rawReasoning) ? rawReasoning.filter((value): value is string => typeof value === "string") : [];
	return toModel({
		id: entry.id,
		name: typeof entry.label === "string" && entry.label.trim() ? entry.label : entry.id,
		images: entry.capabilities?.vision === true,
		reasoning,
		context,
	});
}

/** A model Vibe lists that the catalog cache lacks, from Vibe's own facts: its name and thinking levels. Images
 *  pass through, for Vibe to show or describe. The window is the one Mistral documents for the model, else what
 *  Vibe itself assumes for a model it does not know. */
export function toListedVibeModel(listed: VibeListModel): Model<Api> {
	return toModel({
		id: listed.alias,
		name: listed.name,
		images: true,
		reasoning: listed.thinkingLevels,
		context: DOCUMENTED_CONTEXT_WINDOWS.get(listed.modelName) ?? VIBE_UNLISTED_MODEL_CONTEXT_WINDOW,
	});
}

/** Parse the cache text: freshest unexpired credential entry, Mistral-served models only. */
export function parseVibeCatalog(text: string, nowSeconds: number): VibeCatalog {
	let raw: unknown;
	try { raw = JSON.parse(text); } catch { return { state: "unreadable", models: [] }; }
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { state: "unreadable", models: [] };

	let freshest: { storedAt: number; models: unknown[] } | undefined;
	let sawEntry = false;
	for (const value of Object.values(raw as Record<string, unknown>)) {
		if (!value || typeof value !== "object") continue;
		const { stored_at_timestamp: storedAt, payload } = value as { stored_at_timestamp?: unknown; payload?: { models?: unknown } };
		if (typeof storedAt !== "number" || !Array.isArray(payload?.models)) continue;
		sawEntry = true;
		if (nowSeconds - storedAt > VIBE_CATALOG_TTL_SECONDS) continue;
		if (!freshest || storedAt > freshest.storedAt) freshest = { storedAt, models: payload.models };
	}
	if (!freshest) return { state: sawEntry ? "expired" : "unreadable", models: [] };

	const seen = new Set<string>();
	const models: Model<Api>[] = [];
	for (const entry of freshest.models) {
		if (!entry || typeof entry !== "object") continue;
		const model = toVibeModel(entry as CatalogEntry);
		if (!model || seen.has(model.id)) continue;
		seen.add(model.id);
		models.push(model);
	}
	return { state: "ready", models };
}

/** What a probe of Vibe's model list depends on: the cache file's path and model ids, and config.toml's path and
 *  contents (a rewrite that changes neither keeps Vibe's last answer in force). */
function probeKey(catalogFile: string, models: readonly Model<Api>[], configFile: string): string {
	const hash = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
	let config = "missing";
	try {
		config = hash(fs.readFileSync(/* turbopackIgnore: true */ configFile, "utf8"));
	} catch { /* No config.toml: Vibe runs on its defaults. */ }
	const ids = hash(JSON.stringify(models.map((model) => model.id).sort()));
	return `${catalogFile}\0${ids}\0${configFile}\0${config}`;
}

let memo: { statKey: string; catalog: VibeCatalog } | undefined;

/** Read-only, never throws. Memoized on both files' path, size, mtime and the TTL hour. */
export function readVibeCatalog(file = vibeCatalogPath(), now = Date.now(), configFile = vibeConfigPath()): VibeCatalog {
	let stat: fs.Stats;
	try { stat = fs.statSync(/* turbopackIgnore: true */ file); } catch { return { state: "missing", models: [] }; }
	const nowSeconds = Math.floor(now / 1000);
	let configStat = "missing";
	try {
		const config = fs.statSync(/* turbopackIgnore: true */ configFile);
		configStat = `${config.size}\0${config.mtimeMs}`;
	} catch { /* No config.toml. */ }
	const statKey = `${file}\0${stat.size}\0${stat.mtimeMs}\0${configFile}\0${configStat}\0${Math.floor(nowSeconds / 3600)}`;
	if (memo?.statKey === statKey) return memo.catalog;
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"); } catch { return { state: "unreadable", models: [], key: probeKey(file, [], configFile) }; }
	const parsed = parseVibeCatalog(text, nowSeconds);
	const catalog = { ...parsed, key: probeKey(file, parsed.models, configFile) };
	memo = { statKey, catalog };
	return catalog;
}
