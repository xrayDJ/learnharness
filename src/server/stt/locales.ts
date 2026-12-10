/**
 * App dictation codes → model locales.
 *
 * The app's language table (`src/core/dictation.ts`) is inherited from the cloud
 * provider this fork replaced and stays the UI contract (105 codes); a local
 * model speaks far fewer (the Nemotron build lists 32). This module decides what
 * the model is actually asked for, and — on the owner's instruction — REFUSES a
 * language the model cannot speak rather than substituting English: a silent
 * swap puts the wrong words in the user's mouth, and this build would rather
 * name the problem. (2026-12-01 decision; the previous cloud-era behaviour
 * mapped anything unknown onto en-US.)
 *
 * Some models advertise base ISO 639 codes only (canary-1b-v2 lists bg, hr, cs,
 * da, nl, en, …). Asking those for "it-IT" refused every language, so a region
 * the model does not distinguish now falls back to its base code — still the
 * same language, never a different one (owner decision, 2026-12-10).
 */

const LOCALES: Record<string, string> = {
	en: "en-US", "en-US": "en-US", "en-GB": "en-GB",
	it: "it-IT", "it-IT": "it-IT",
	es: "es-ES", "es-419": "es-US", "es-US": "es-US", "es-ES": "es-ES",
	fr: "fr-FR", "fr-FR": "fr-FR", "fr-CA": "fr-CA",
	de: "de-DE", "de-DE": "de-DE", "de-CH": "de-DE",
	pt: "pt-PT", "pt-BR": "pt-BR", "pt-PT": "pt-PT",
	nl: "nl-NL", "nl-NL": "nl-NL",
	ru: "ru-RU", "ru-RU": "ru-RU",
	tr: "tr-TR", "tr-TR": "tr-TR",
	pl: "pl-PL", "pl-PL": "pl-PL",
	sv: "sv-SE", "sv-SE": "sv-SE",
	da: "da-DK", "da-DK": "da-DK",
	nb: "nb-NO", "nb-NO": "nb-NO", no: "nb-NO",
	fi: "fi-FI", "fi-FI": "fi-FI",
	cs: "cs-CZ", "cs-CZ": "cs-CZ",
	sk: "sk-SK", "sk-SK": "sk-SK",
	hu: "hu-HU", "hu-HU": "hu-HU",
	ro: "ro-RO", "ro-RO": "ro-RO",
	bg: "bg-BG", "bg-BG": "bg-BG",
	hr: "hr-HR", "hr-HR": "hr-HR",
	uk: "uk-UA", "uk-UA": "uk-UA",
	ar: "ar-AR", "ar-AR": "ar-AR",
	hi: "hi-IN", "hi-IN": "hi-IN",
	ja: "ja-JP", "ja-JP": "ja-JP",
	ko: "ko-KR", "ko-KR": "ko-KR",
	vi: "vi-VN", "vi-VN": "vi-VN",
	zh: "zh-CN", "zh-CN": "zh-CN",
	// The model lists et-EE and the app offers bare "et": without this the
	// Estonian setting ran as English, which is exactly what refusal removes.
	et: "et-EE", "et-EE": "et-EE",
};

/** The language used when the app asks for multilingual mode or names none. */
export const DEFAULT_LOCALE = "en-US";

/**
 * The app code as a model locale, or null when the app's own table has no
 * mapping for it (a bare code such as `af`). Hyphenated codes pass through: the
 * table cannot list everything, and the model is the authority on those.
 */
export function localeFor(raw: string | null | undefined): string | null {
	if (!raw || raw === "multi") return DEFAULT_LOCALE;
	const known = LOCALES[raw];
	if (known) return known;
	return raw.includes("-") ? raw : null;
}

export type LocaleDecision =
	| { ok: true; language: string }
	| { ok: false; requested: string; reason: string };

/**
 * Decide what to ask the model for, or refuse with a sentence the status route
 * and the logs can show. An empty `supported` list means the model did not
 * advertise its languages; the request then passes through unchanged. A model
 * that distinguishes no region is asked for the base code instead of being
 * refused: canary-1b-v2 advertises `it`, so "it-IT" becomes "it".
 */
export function resolveLocale(raw: string | null | undefined, supported: readonly string[]): LocaleDecision {
	const requested = localeFor(raw);
	if (!requested) {
		return {
			ok: false,
			requested: String(raw),
			reason: `the app's language table has no model locale for "${String(raw)}"`,
		};
	}
	if (supported.length === 0 || supported.includes(requested)) {
		return { ok: true, language: requested };
	}
	const base = requested.split("-")[0] as string;
	if (base !== requested && supported.includes(base)) {
		return { ok: true, language: base };
	}
	return {
		ok: false,
		requested,
		reason: `the loaded model does not speak ${requested}; it offers ${summarize(supported)}`,
	};
}

function summarize(supported: readonly string[]): string {
	const shown = supported.slice(0, 8).join(", ");
	return supported.length > 8 ? `${shown} and ${supported.length - 8} more` : shown;
}
