import { listVibeAcceptedModels, type ListAcceptedModels } from "./acp-service.ts";
import type { VibeListModel } from "./catalog.ts";

type AcceptedState = { models: ReadonlyMap<string, VibeListModel>; answeredAt: number };

/** How long Vibe's answer stands before the next listing asks Vibe again, in the background. */
export const ACCEPTED_MODELS_MAX_AGE_MS = 10 * 60_000;

/** Answers kept per catalog version, most recent first, so a late probe for an old version never displaces a newer one. */
const REMEMBERED_VERSIONS = 3;

/** What Vibe listed for one catalog version, by alias. Unknown until a probe succeeds. */
export class AcceptedModels {
	private states = new Map<string, AcceptedState>();
	private inflight = new Map<string, Promise<void>>();

	constructor(
		private readonly probe: ListAcceptedModels = listVibeAcceptedModels,
		private readonly maxAgeMs = ACCEPTED_MODELS_MAX_AGE_MS,
		private readonly now: () => number = Date.now,
	) {}

	/** The models Vibe listed for this catalog version, by alias, or undefined while unknown. An answer stays in
	 *  force until a newer one replaces it; its age only decides when Vibe is asked again. */
	get(catalogKey: string): ReadonlyMap<string, VibeListModel> | undefined {
		return this.states.get(catalogKey)?.models;
	}

	/** Whether a probe for this catalog version is running. */
	refreshing(catalogKey: string): boolean {
		return this.inflight.has(catalogKey);
	}

	/** Starts a probe unless one for this catalog version is running or its answer is still fresh. */
	ensure(catalogKey: string): void {
		if (this.inflight.has(catalogKey)) return;
		const state = this.states.get(catalogKey);
		if (state && this.now() - state.answeredAt < this.maxAgeMs) return;
		void this.refresh(catalogKey);
	}

	/** Probes now; a failed probe keeps the last known answer. A probe already running for this version is joined. */
	refresh(catalogKey: string): Promise<void> {
	const running = this.inflight.get(catalogKey);
	if (running) return running;
		const promise = this.probe().then((models) => {
			if (models) {
				this.states.delete(catalogKey);
				this.states.set(catalogKey, { models: new Map(models.map((model) => [model.alias, model])), answeredAt: this.now() });
				for (const key of this.states.keys()) {
					if (this.states.size <= REMEMBERED_VERSIONS) break;
					if (key !== catalogKey) this.states.delete(key);
				}
			}
		}, () => {}).finally(() => {
			if (this.inflight.get(catalogKey) === promise) this.inflight.delete(catalogKey);
		});
		this.inflight.set(catalogKey, promise);
		return promise;
	}
}
