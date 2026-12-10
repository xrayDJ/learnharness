export const MISTRAL_VIBE_PROVIDER = "mistral-vibe";

/** Where the Mistral-hosted model list comes from: Vibe's own catalog cache. */
export type MistralVibeCatalogState = "ready" | "missing" | "expired" | "unreadable";

/** Whether Vibe trusts LearnHarness's workspace folder, which the tutor's prompt needs. */
export type MistralVibeTrustState = "trusted" | "missing";

/** Installation/version, catalog-cache and workspace-trust state only. Never an authentication, quota, or billing verdict. */
export interface MistralVibeStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
	catalog: MistralVibeCatalogState;
	modelCount: number;
	trust: MistralVibeTrustState;
}

// The only version whose ACP agent, VIBE_* config layer, VIBE_TOOLS permissions,
// workspace trust and agent-profile prompts were verified against a live CLI.
export const MISTRAL_VIBE_MINIMUM_VERSION = "3.2.2";
