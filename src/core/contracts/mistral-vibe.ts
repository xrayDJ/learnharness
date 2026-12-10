export const MISTRAL_VIBE_PROVIDER = "mistral-vibe";

/** Where the Mistral-hosted model list comes from: Vibe's own catalog cache. */
export type MistralVibeCatalogState = "ready" | "missing" | "expired" | "unreadable";

/** Installation/version and catalog-cache state only. Never an authentication, quota, or billing verdict. */
export interface MistralVibeStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
	catalog: MistralVibeCatalogState;
	modelCount: number;
}

// The only version whose headless stream, VIBE_* config layer, VIBE_TOOLS
// permissions and MCP image results were verified against a live CLI.
export const MISTRAL_VIBE_MINIMUM_VERSION = "3.2.2";
