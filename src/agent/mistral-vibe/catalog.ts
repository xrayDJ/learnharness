import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

import type { MistralVibeCatalogState } from "../../core/contracts/mistral-vibe.ts";
import { MISTRAL_VIBE_API, MISTRAL_VIBE_PROVIDER } from "./constants.ts";

/** Vibe's own TTL for `model_catalog_cache.json` (MODEL_CATALOG_CACHE_TTL_SECONDS). */
export const VIBE_CATALOG_TTL_SECONDS = 30 * 24 * 60 * 60;

/** LearnHarness never sends more than this per response through Vibe; the catalog has no output limit. */
const PLACEHOLDER_MAX_TOKENS = 32_768;

export interface VibeCatalog {
	state: MistralVibeCatalogState;
	models: Model<Api>[];
	/** Identifies the cache file version read (path, size, mtime); absent when there is no file. */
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

type CatalogEntry = {
	id?: unknown;
	label?: unknown;
	provider?: unknown;
	max_context_length?: unknown;
	parameters?: { reasoning?: unknown } | null;
	capabilities?: { completion_chat?: unknown; function_calling?: unknown; vision?: unknown } | null;
};

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Catalog `reasoning` wire values → pi levels. "none" is Vibe's off level; a level the model does not list is unsupported. */
export function toThinkingLevelMap(reasoning: readonly string[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = { off: reasoning.includes("none") ? "off" : null };
	for (const level of THINKING_LEVELS) map[level] = reasoning.includes(level) ? level : null;
	return map;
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
	const thinks = reasoning.some((value) => value !== "none");
	return {
		id: entry.id,
		name: typeof entry.label === "string" && entry.label.trim() ? entry.label : entry.id,
		api: MISTRAL_VIBE_API,
		provider: MISTRAL_VIBE_PROVIDER,
		baseUrl: "",
		input: entry.capabilities?.vision === true ? ["text", "image"] : ["text"],
		// Pi-required placeholders, not prices: Vibe's own auth decides charges.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: thinks,
		...(thinks ? { thinkingLevelMap: toThinkingLevelMap(reasoning) } : {}),
		contextWindow: context,
		maxTokens: Math.min(PLACEHOLDER_MAX_TOKENS, context),
	};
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

let memo: { key: string; catalog: VibeCatalog } | undefined;

/** Read-only, never throws. Memoized on path, size, mtime and the TTL day. */
export function readVibeCatalog(file = vibeCatalogPath(), now = Date.now()): VibeCatalog {
	let stat: fs.Stats;
	try { stat = fs.statSync(/* turbopackIgnore: true */ file); } catch { return { state: "missing", models: [] }; }
	const nowSeconds = Math.floor(now / 1000);
	const fileKey = `${file}\0${stat.size}\0${stat.mtimeMs}`;
	const key = `${fileKey}\0${Math.floor(nowSeconds / 3600)}`;
	if (memo?.key === key) return memo.catalog;
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"); } catch { return { state: "unreadable", models: [], key: fileKey }; }
	const catalog = { ...parseVibeCatalog(text, nowSeconds), key: fileKey };
	memo = { key, catalog };
	return catalog;
}
