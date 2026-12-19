import type { Api, Model } from "@earendil-works/pi-ai";

import { AcceptedModels } from "./accepted-models.ts";
import { readVibeCatalog, readVibeModelRoutes, toListedVibeModel, type VibeCatalog, type VibeListModel, type VibeModelRoutes } from "./catalog.ts";

/** Test seam (liveProcessIdleTimeoutMs idiom): what Vibe listed for the current catalog and config files. */
export const vibeAcceptedModels = { current: new AcceptedModels() };

/** The models Vibe will run: each cached model it lists, with the catalog's facts, then one entry for each
 *  listed name the cache lacks. A model Vibe serves through Mistral takes the catalog's entry for the name it
 *  sends, under the alias LearnHarness keeps, and only when the cache has no such entry does the one named by
 *  the alias apply; any other model takes Vibe's own facts. */
export function offeredModels(catalog: VibeCatalog, listed: ReadonlyMap<string, VibeListModel>, routes: VibeModelRoutes = readVibeModelRoutes()): Model<Api>[] {
	const byName = new Map<string, Model<Api>>();
	for (const model of listed.values()) {
		if (!routes.mistralServed(model.alias)) continue;
		const entry = catalog.models.find((catalogModel) => catalogModel.id === model.modelName);
		if (entry && entry.id !== model.alias) byName.set(model.alias, entry);
	}
	const cached = catalog.models.filter((model) => listed.has(model.id) && !byName.has(model.id));
	const known = new Set(cached.map((model) => model.id));
	const rest = [...listed.values()].filter((model) => !known.has(model.alias)).map((model) => {
		const entry = byName.get(model.alias);
		return entry ? { ...entry, id: model.alias } : toListedVibeModel(model);
	});
	return [...cached, ...rest];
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
