import type { Api, Model } from "@earendil-works/pi-ai";

import { AcceptedModels } from "./accepted-models.ts";
import { readVibeCatalog, type VibeCatalog } from "./catalog.ts";

/** Test seam (liveProcessIdleTimeoutMs idiom): what Vibe accepted for the current catalog file. */
export const vibeAcceptedModels = { current: new AcceptedModels() };

/**
 * The Mistral-hosted catalog models Vibe will run. Vibe hides some catalog entries
 * (plan, experiments), so once a probe has listed the names it accepts, only those
 * are offered; until then the whole cached list is, so saved pins keep resolving.
 * `probe` starts a background probe; model listing itself never spawns.
 */
export function vibeModels({ probe = false }: { probe?: boolean } = {}, catalog: VibeCatalog = readVibeCatalog()): Model<Api>[] {
	if (!catalog.key) return catalog.models;
	if (probe) vibeAcceptedModels.current.ensure(catalog.key);
	const accepted = vibeAcceptedModels.current.get(catalog.key);
	return accepted ? catalog.models.filter((model) => accepted.has(model.id)) : catalog.models;
}

/** Re-asks Vibe now (Settings "Check again"), then returns the catalog and its offered models. */
export async function refreshVibeModels(): Promise<{ catalog: VibeCatalog; models: Model<Api>[] }> {
	const catalog = readVibeCatalog();
	if (catalog.key && catalog.models.length > 0) await vibeAcceptedModels.current.refresh(catalog.key);
	return { catalog, models: vibeModels({}, catalog) };
}
