/** Settings → PDF reading → Mistral OCR (owner, 2026-12-12): on unless turned off. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, afterEach } from "node:test";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const testData = mkdtempSync(join(tmpdir(), "lh-mistral-ocr-setting-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");
const { parseMistralOcrSettingsBody, SETTINGS_SECTIONS } = await import("../src/server/settings-body.ts");
const { mistralOcrAllowed } = await import("../src/server/mistral-ocr-setting.ts");
const { convertPdfForImport } = await import("../src/server/pdf-import.ts");
const { mistralOcrOverride } = await import("../src/agent/subagents/mistral-ocr.ts");
const { doclingOverride } = await import("../src/agent/docling/reader.ts");
const { writeSettings } = await import("../src/store/settings.ts");

const savedKey = process.env.MISTRAL_API_KEY;
afterEach(() => {
	writeSettings({ version: 1 });
	mistralOcrOverride.current = undefined;
	doclingOverride.current = undefined;
	doclingOverride.enabled = undefined;
	if (savedKey === undefined) delete process.env.MISTRAL_API_KEY;
	else process.env.MISTRAL_API_KEY = savedKey;
});

async function save(body: unknown) {
	return PUT(new Request("http://test/api/settings/mistralOcr", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		{ params: Promise.resolve({ section: "mistralOcr" }) });
}

test("the section parses strictly, and only a stored false turns Mistral OCR off", () => {
	assert.ok(Object.keys(SETTINGS_SECTIONS).includes("mistralOcr"));
	assert.deepEqual(parseMistralOcrSettingsBody({ enabled: false, extra: 1 }), { ok: true, settings: { enabled: false } });
	for (const raw of [true, null, [], { enabled: "false" }]) assert.equal(parseMistralOcrSettingsBody(raw).ok, false);
	for (const raw of [null, [], true, { enabled: 0 }]) assert.notEqual(sanitizeUserSettings({ version: 1, mistralOcr: raw })?.mistralOcr?.enabled, false);
	assert.deepEqual(sanitizeUserSettings({ version: 1, mistralOcr: { enabled: false } })?.mistralOcr, { enabled: false });
});

test("on by default; the Settings toggle turns it off and on", async () => {
	writeSettings({ version: 1 });
	assert.equal(mistralOcrAllowed(), true);
	const off = await save({ enabled: false });
	assert.equal(off.status, 200);
	assert.deepEqual((await off.json()).settings.mistralOcr, { enabled: false });
	assert.equal(mistralOcrAllowed(), false);
	await save({ enabled: true });
	assert.equal(mistralOcrAllowed(), true);
});

test("turned off, the notes import never calls Mistral OCR even with a key", async () => {
	process.env.MISTRAL_API_KEY = "test-key";
	let calls = 0;
	mistralOcrOverride.current = { async ocrPdf() { calls++; throw new Error("unused"); } };
	doclingOverride.current = { async convertPdf() { throw new Error("unused"); } };
	doclingOverride.enabled = false;
	const pdf = () => tinyPdf([{ runs: [{ text: "Born digital text", x: 72, y: 700 }] }]);
	await save({ enabled: false });
	const local = await convertPdfForImport(pdf(), 1000);
	assert.equal(calls, 0);
	assert.equal(local.kind === "converted" && local.source, "pdfjs");
	assert.equal(local.kind === "converted" && local.ocrFailure, undefined, "turning it off is not a failure");
	await save({ enabled: true });
	await convertPdfForImport(pdf(), 1000);
	assert.equal(calls, 1, "turned back on, OCR runs again");
});
