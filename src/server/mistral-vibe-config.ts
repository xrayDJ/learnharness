import { grantVibeWorkspaceTrust } from "../agent/mistral-vibe/acp-service.ts";
import { getVibeBinary } from "../agent/mistral-vibe/binary.ts";
import { vibeModels } from "../agent/mistral-vibe/models.ts";
import { isVibeWorkspaceTrusted, removeVibeWorkspaceTrust } from "../agent/mistral-vibe/workspace.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, not a process-wide cache. Existing runs retain
 * their engines; only new admissions consult it. */
export function mistralVibeEnabled(): boolean {
	return settingsStore.readSettings()?.mistralVibe?.enabled === true;
}

/** Opt-in, installation, a trusted workspace (the tutor's prompt needs it) and a usable
 * model catalog only, never authenticated readiness. Only when enabled does it start the
 * background check of which models Vibe accepts. */
export function mistralVibeAvailable(): boolean {
	return mistralVibeEnabled() && getVibeBinary() !== null && isVibeWorkspaceTrusted() && vibeModels({ probe: true }).length > 0;
}

/** Trusts the workspace unless Vibe already does. Never throws. */
export async function ensureMistralVibeTrust(grant = grantVibeWorkspaceTrust): Promise<boolean> {
	if (isVibeWorkspaceTrusted()) return true;
	return (await grant()) && isVibeWorkspaceTrusted();
}

/**
 * Keeps Vibe's trust in step with the opt-in: turning Vibe on trusts LearnHarness's
 * workspace, turning it off removes exactly that entry. A failure never blocks the
 * settings write; Settings shows the trust state and Check again retries.
 */
export async function syncMistralVibeTrust(enabled: boolean): Promise<void> {
	try {
		if (enabled) await ensureMistralVibeTrust();
		else removeVibeWorkspaceTrust();
	} catch (error) {
		console.error("Mistral Vibe workspace trust update failed:", error);
	}
}
