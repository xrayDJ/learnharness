import { listVibeAcceptedModels, type ListAcceptedModels } from "./acp-service.ts";

type AcceptedState = { catalogKey: string; names: ReadonlySet<string> };

/** What Vibe accepted for one catalog-file version. Unknown until a probe succeeds. */
export class AcceptedModels {
	private state: AcceptedState | undefined;
	private inflight: { catalogKey: string; promise: Promise<void> } | undefined;

	constructor(private readonly probe: ListAcceptedModels = listVibeAcceptedModels) {}

	/** Accepted names for this catalog version, or undefined while unknown. */
	get(catalogKey: string): ReadonlySet<string> | undefined {
		return this.state?.catalogKey === catalogKey ? this.state.names : undefined;
	}

	/** Starts a probe unless one for this catalog version is known or running. */
	ensure(catalogKey: string): void {
		if (this.get(catalogKey) || this.inflight?.catalogKey === catalogKey) return;
		void this.refresh(catalogKey);
	}

	/** Probes now; a failed probe keeps the last known answer. */
	refresh(catalogKey: string): Promise<void> {
		if (this.inflight?.catalogKey === catalogKey) return this.inflight.promise;
		const promise = this.probe().then((names) => {
			if (names) this.state = { catalogKey, names: new Set(names) };
		}, () => {}).finally(() => {
			if (this.inflight?.promise === promise) this.inflight = undefined;
		});
		this.inflight = { catalogKey, promise };
		return promise;
	}
}
