/**
 * The notes import's PDF door with Mistral OCR (owner decision, 2026-11-27):
 * with a key the route imports OCR text — including image-only slide decks
 * that used to be refused — and a failed OCR degrades to the local pdfjs
 * extraction with the reason in the notice. The OCR client's wire behavior is
 * covered by mistral-ocr.test.ts; this file asserts the route composition.
 */
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, it } from "node:test";
import { POST } from "../app/api/graph/import/route.ts";
import { extraction } from "../src/server/index.ts";
import { MistralOcrError, mistralOcrOverride } from "../src/agent/subagents/mistral-ocr.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const originalImport = extraction.importNotes;
after(() => { extraction.importNotes = originalImport; });

const savedKey = process.env.MISTRAL_API_KEY;
const captured: string[] = [];

beforeEach(() => {
	process.env.MISTRAL_API_KEY = "test-key";
	mistralOcrOverride.current = undefined;
	captured.length = 0;
	extraction.importNotes = async ({ text }) => {
		captured.push(text);
		return { nodes: 0, chains: 0 };
	};
});

afterEach(() => {
	mistralOcrOverride.current = undefined;
	if (savedKey === undefined) delete process.env.MISTRAL_API_KEY;
	else process.env.MISTRAL_API_KEY = savedKey;
});

function importRequest(name: string, bytes: Uint8Array<ArrayBuffer>) {
	const form = new FormData();
	form.append("files", new File([bytes], name, { type: "application/pdf" }));
	return new Request("http://localhost/api/graph/import", { method: "POST", body: form });
}

async function importOne(name: string, bytes: Uint8Array<ArrayBuffer>) {
	const response = await POST(importRequest(name, bytes));
	assert.equal(response.status, 200);
	const { results } = await response.json();
	assert.equal(results.length, 1);
	return results[0] as { ok: boolean; error?: string; notice?: string; outcome: string };
}

// Fresh bytes per test: pdfjs may take ownership of a buffer it parses.
const textPdf = () => tinyPdf([{ runs: [{ text: "Local extraction text about integrals", x: 72, y: 700, size: 12 }] }]);
const scanPdf = () => tinyPdf([{ image: true }, { image: true }]);

it("imports OCR text and names the model in the notice", async () => {
	const seen: { pageCount?: number; bytes?: number }[] = [];
	mistralOcrOverride.current = {
		async ocrPdf(data, options) {
			seen.push({ pageCount: options?.pageCount, bytes: data.byteLength });
			return {
				model: "mistral-ocr-latest",
				pages: [
					{ number: 1, markdown: "# Time dependent solution I\n\nV(x,t) = ..." },
					{ number: 2, markdown: "Equation block: $-\\tau_m \\partial_t V$" },
				],
				pagesProcessed: 2,
			};
		},
	};
	const bytes = textPdf();
	const result = await importOne("lecture.pdf", bytes);
	assert.equal(result.ok, true);
	assert.deepEqual(seen, [{ pageCount: 1, bytes: bytes.byteLength }], "OCR ran once over the whole document, with the bytes intact");
	assert.match(result.notice ?? "", /OCR via mistral-ocr-latest/);
	assert.match(captured[0]!, /--- Page 1 ---/);
	assert.match(captured[0]!, /Time dependent solution I/);
	assert.match(captured[0]!, /--- Page 2 ---/);
});

it("OCR is what makes an image-only PDF importable", async () => {
	mistralOcrOverride.current = {
		async ocrPdf() {
			return {
				model: "mistral-ocr-latest",
				pages: [{ number: 1, markdown: "Scanned slide one" }, { number: 2, markdown: "Scanned slide two" }],
				pagesProcessed: 2,
			};
		},
	};
	const result = await importOne("scan.pdf", scanPdf());
	assert.equal(result.ok, true, "an image-only deck used to be refused");
	assert.match(captured[0]!, /Scanned slide one/);
	assert.match(result.notice ?? "", /OCR via mistral-ocr-latest/);
});

it("refuses an image-only PDF with the key hint when OCR is off", async () => {
	delete process.env.MISTRAL_API_KEY;
	let called = 0;
	mistralOcrOverride.current = { async ocrPdf() { called++; throw new Error("unused"); } };
	const result = await importOne("scan.pdf", scanPdf());
	assert.equal(called, 0);
	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /no extractable text.*Mistral API key/);
	assert.equal(captured.length, 0, "no extraction run for a refused file");
});

it("a failed OCR degrades to local extraction and says why", async () => {
	mistralOcrOverride.current = {
		async ocrPdf() {
			throw new MistralOcrError("transient", "Mistral OCR network failure: ECONNRESET");
		},
	};
	const result = await importOne("lecture.pdf", textPdf());
	assert.equal(result.ok, true);
	assert.match(result.notice ?? "", /Mistral OCR was unavailable \(Mistral OCR network failure: ECONNRESET\)/);
	assert.match(captured[0]!, /Local extraction text about integrals/);
	assert.doesNotMatch(captured[0]!, /OCR via/);
});
