import { getVibeBinary } from "../agent/mistral-vibe/binary.ts";
import { vibeModels } from "../agent/mistral-vibe/models.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, not a process-wide cache. Existing runs retain
 * their engines; only new admissions consult it. */
export function mistralVibeEnabled(): boolean {
	return settingsStore.readSettings()?.mistralVibe?.enabled === true;
}

/** Opt-in, installation and a usable model catalog only, never authenticated readiness.
 * Only when enabled does it start the background check of which models Vibe accepts
 * (none for a Vibe version LearnHarness does not support). */
export function mistralVibeAvailable(): boolean {
	return mistralVibeEnabled() && getVibeBinary() !== null && vibeModels({ probe: true }).length > 0;
}
