import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LOCALE, localeFor, resolveLocale } from "../src/server/stt/locales.ts";

/** The 32 locales the Nemotron build advertises (probe, 2026-12-01). */
const NEMOTRON = [
	"en-US", "en-GB", "es-US", "es-ES", "fr-FR", "fr-CA", "it-IT", "pt-BR", "pt-PT", "nl-NL",
	"de-DE", "tr-TR", "ru-RU", "ar-AR", "hi-IN", "ja-JP", "ko-KR", "vi-VN", "uk-UA", "pl-PL",
	"sv-SE", "cs-CZ", "nb-NO", "da-DK", "bg-BG", "fi-FI", "hr-HR", "sk-SK", "zh-CN", "hu-HU",
	"ro-RO", "et-EE",
];

/** The 25 base codes canary-1b-v2 advertises (read from general.languages). */
const CANARY = [
	"bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it",
	"lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk",
];

/** Owner decision (2026-12-01): refuse a language the model cannot speak. */
describe("dictation locale resolution", () => {
	it("maps the app's codes onto model locales", () => {
		assert.equal(localeFor("it"), "it-IT");
		assert.equal(localeFor("pt-BR"), "pt-BR");
		assert.equal(localeFor("de-CH"), "de-DE");
		assert.equal(localeFor("no"), "nb-NO");
		// The model lists et-EE; bare "et" must not decay to English.
		assert.equal(localeFor("et"), "et-EE");
	});

	it("distinguishes multilingual mode, a missing choice, and an unmapped bare code", () => {
		assert.equal(localeFor("multi"), DEFAULT_LOCALE);
		assert.equal(localeFor(null), DEFAULT_LOCALE);
		assert.equal(localeFor(undefined), DEFAULT_LOCALE);
		// A bare language the table does not map cannot be guessed.
		assert.equal(localeFor("af"), null);
		// A locale the table lacks passes through untouched: the model decides.
		assert.equal(localeFor("ar-EG"), "ar-EG");
	});

	it("accepts every locale the model advertises", () => {
		for (const locale of NEMOTRON) {
			assert.deepEqual(resolveLocale(locale, NEMOTRON), { ok: true, language: locale }, locale);
		}
	});

	it("asks a model that distinguishes no region for its base code", () => {
		// canary-1b-v2 advertises these 25 base codes, so every region locale was
		// refused before this fallback.
		for (const [requested, expected] of [["it", "it"], ["en-GB", "en"], ["pt-BR", "pt"], ["es-US", "es"]] as const) {
			assert.deepEqual(resolveLocale(requested, CANARY), { ok: true, language: expected }, requested);
		}
	});

	it("still prefers the exact locale when the model advertises both", () => {
		assert.deepEqual(resolveLocale("it", ["it", "it-IT"]), { ok: true, language: "it-IT" });
	});

	it("still refuses a language the model does not speak at all", () => {
		for (const code of ["ja", "ko", "ar-EG", "af-ZA"]) {
			const decision = resolveLocale(code, CANARY);
			assert.equal(decision.ok, false, code);
			if (decision.ok) continue;
			assert.match(decision.reason, /does not speak/);
		}
	});

	it("refuses a language the model does not speak, naming both sides", () => {
		for (const code of ["ar-EG", "af-ZA", "en-AU", "zh-Hans"]) {
			const decision = resolveLocale(code, NEMOTRON);
			assert.equal(decision.ok, false, code);
			if (decision.ok) continue;
			assert.match(decision.reason, /does not speak/);
			assert.ok(decision.reason.includes(localeFor(code) as string));
			assert.match(decision.reason, /en-US/);
		}
	});

	it("refuses a bare code the app's table cannot map", () => {
		const decision = resolveLocale("af", NEMOTRON);
		assert.equal(decision.ok, false);
		if (decision.ok) return;
		assert.match(decision.reason, /no model locale for "af"/);
	});

	it("passes the request through when the model advertises no languages", () => {
		assert.deepEqual(resolveLocale("ar-EG", []), { ok: true, language: "ar-EG" });
		assert.deepEqual(resolveLocale("multi", []), { ok: true, language: DEFAULT_LOCALE });
	});

	it("summarizes a long language list instead of dumping it", () => {
		const decision = resolveLocale("ar-EG", NEMOTRON);
		assert.equal(decision.ok, false);
		if (decision.ok) return;
		assert.match(decision.reason, /and 24 more/);
	});
});
