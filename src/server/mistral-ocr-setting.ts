import { settingsStore } from "../store/settings.ts";

/** Settings → PDF reading → Mistral OCR (owner, 2026-12-12): on unless turned off.
 *  Read fresh per PDF; the Mistral key and LH_MISTRAL_OCR=0 still gate it. */
export function mistralOcrAllowed(): boolean {
	return settingsStore.readSettings()?.mistralOcr?.enabled !== false;
}
