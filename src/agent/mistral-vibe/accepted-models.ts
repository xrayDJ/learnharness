import { listVibeAcceptedModels, type ListAcceptedModels } from "./acp-service.ts";
import type { VibeListModel } from "./catalog.ts";

type AcceptedState = { catalogKey: string; models: ReadonlyMap<string, VibeListModel> };

/** What Vibe listed for one catalog version, by alias. Unknown until a probe succeeds. */
export class AcceptedModels {
	private state: AcceptedState | undefined;
	private inflight: { catalogKey: string; promise: Promise<void> } | undefined;

	constructor(private readonly probe: ListAcceptedModels = listVibeAcceptedModels) {}

	/** The models Vibe listed for this catalog version, by alias, or undefined while unknown. */
	get(catalogKey: string): ReadonlyMap<string, VibeListModel> | undefined {
		return this.state?.catalogKey === catalogKey ? this.state.models : undefined;
	}

	/** Starts a probe unless one for this catalog version is known or running. */
	ensure(catalogKey: string): void {
		if (this.get(catalogKey) || this.inflight?.catalogKey === catalogKey) return;
		void this.refresh(catalogKey);
	}

	/** Probes now; a failed probe keeps the last known answer. */
	refresh(catalogKey: string): Promise<void> {
		if (this.inflight?.catalogKey === catalogKey) return this.inflight.promise;
		const promise = this.probe().then((models) => {
			if (models) this.state = { catalogKey, models: new Map(models.map((model) => [model.alias, model])) };
		}, () => {}).finally(() => {
			if (this.inflight?.promise === promise) this.inflight = undefined;
		});
		this.inflight = { catalogKey, promise };
		return promise;
	}
}
