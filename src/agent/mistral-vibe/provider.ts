import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";

import { vibeModels } from "./models.ts";
import { MISTRAL_VIBE_PROVIDER } from "./constants.ts";

/** Models come from Vibe's own catalog cache, re-read when it or config.toml changes: the cached models
 * Vibe lists, plus the listed ones the cache lacks, once Vibe's list is known. */
export function createMistralVibeProvider(
	streamSimple: StreamFunction<Api, SimpleStreamOptions>,
	listModels: () => Model<Api>[] = () => vibeModels(),
): Provider {
	const base = createProvider({
		id: MISTRAL_VIBE_PROVIDER,
		name: "Mistral Vibe",
		auth: { apiKey: { name: "Mistral Vibe CLI", resolve: async () => ({ auth: {}, source: "vibe CLI" }) } },
		models: [],
		api: { stream: streamSimple, streamSimple },
	});
	return {
		...base,
		getModels: () => listModels(),
		getAllModels: () => listModels(),
	};
}
