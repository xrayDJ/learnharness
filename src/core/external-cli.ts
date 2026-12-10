import { CLAUDE_CODE_PROVIDER } from "./contracts/claude-code.ts";
import { MISTRAL_VIBE_PROVIDER } from "./contracts/mistral-vibe.ts";

/** Providers served by an externally installed CLI that owns authentication,
 * routing and billing: unpriced, "CLI billing", and no provider session reuse. */
export function isExternalCliProvider(provider: string | undefined): boolean {
	return provider === CLAUDE_CODE_PROVIDER || provider === MISTRAL_VIBE_PROVIDER;
}

/** True for a `provider:model` key served by an external CLI. */
export function isExternalCliModelKey(key: string): boolean {
	const colon = key.indexOf(":");
	return colon > 0 && isExternalCliProvider(key.slice(0, colon));
}
