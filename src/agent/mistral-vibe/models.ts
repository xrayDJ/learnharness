import type { Api, Model } from "@earendil-works/pi-ai";

import { AcceptedModels } from "./accepted-models.ts";
import { readVibeCatalog, toListedVibeModel, type VibeCatalog, type VibeListModel } from "./catalog.ts";

/** Test seam (liveProcessIdleTimeoutMs idiom): what Vibe listed for the current catalog and config files. */
export const vibeAcceptedModels = { current: new AcceptedModels() };

/** The models Vibe will run: each cached model it lists, with the catalog's facts, then one entry for each
 *  listed name the cache lacks. */
function offeredModels(catalog: VibeCatalog, listed: ReadonlyMap<string, VibeListModel>): Model<Api>[] {
	const cached = catalog.models.filter((model) => listed.has(model.id));
	const known = new Set(cached.map((model) => model.id));
	return [...cached, ...[...listed.values()].filter((model) => !known.has(model.alias)).map(toListedVibeModel)];
}

/**
 * The models Vibe will run. Vibe hides some catalog entries (plan, experiments) and lists models the catalog
 * cache does not describe (those added to its config.toml), so once a probe has read the models it offers,
 * exactly those are offered; until then the whole cached list is, so saved pins keep resolving.
 * `probe` starts a background probe; model listing itself never spawns.
 */
export function vibeModels({ probe = false }: { probe?: boolean } = {}, catalog: VibeCatalog = readVibeCatalog()): Model<Api>[] {
	if (!catalog.key) return catalog.models;
	if (probe) vibeAcceptedModels.current.ensure(catalog.key);
	const listed = vibeAcceptedModels.current.get(catalog.key);
	return listed ? offeredModels(catalog, listed) : catalog.models;
}

/** Re-asks Vibe now (Settings "Check again"), then returns the catalog and its offered models. */
export async function refreshVibeModels(): Promise<{ catalog: VibeCatalog; models: Model<Api>[] }> {
	const catalog = readVibeCatalog();
	if (catalog.key && catalog.models.length > 0) await vibeAcceptedModels.current.refresh(catalog.key);
	return { catalog, models: vibeModels({}, catalog) };
}
