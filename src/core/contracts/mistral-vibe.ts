export const MISTRAL_VIBE_PROVIDER = "mistral-vibe";

/** The state of Vibe's own catalog cache, where the Mistral-hosted models come from. */
export type MistralVibeCatalogState = "ready" | "missing" | "expired" | "unreadable";

/**
 * Installation/version and catalog-cache state only. Never an authentication, quota, or
 * billing verdict. `meets-minimum` is a supported version; `unsupported` is a newer one
 * LearnHarness's Vibe patch was not verified against.
 */
export interface MistralVibeStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "unsupported" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
	catalog: MistralVibeCatalogState;
	modelCount: number;
}

// The versions whose ACP agent, VIBE_* config layer and internals the LearnHarness
// patch (src/agent/mistral-vibe/patch.ts) were verified against a live CLI.
export const MISTRAL_VIBE_SUPPORTED_VERSIONS: readonly string[] = ["3.2.2"];
export const MISTRAL_VIBE_MINIMUM_VERSION = "3.2.2";

/** The Settings status and the refusal for a Vibe version the patch was not verified against. */
export function unsupportedVibeMessage(version: string, supported: readonly string[] = MISTRAL_VIBE_SUPPORTED_VERSIONS): string {
	return `Mistral Vibe ${version} isn't supported (supported: ${supported.join(", ")}).`;
}
