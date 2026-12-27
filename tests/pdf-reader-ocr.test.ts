/**
 * pdf-reader × Mistral OCR (owner decision, 2026-11-27): with a key the whole
 * document is OCR'd once and every text tool reads that text; the triage
 * readout says so; a failed OCR degrades to the pdfjs layer without failing
 * the read. The OCR client itself is covered by mistral-ocr.test.ts — this
 * file asserts the loop wiring through the override seam.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import { runPdfReaderAgent } from "../src/agent/subagents/pdf-reader.ts";
import { MistralOcrError, mistralOcrOverride, type OcrClient } from "../src/agent/subagents/mistral-ocr.ts";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "sample-3page.pdf");

/** A faux engine that records every context it was handed (the loop's
 *  messages carry the tool results the assertions need). */
function captureEngine(steps: FauxResponseStep[], seen: string[]): PiEngine {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	const streamSimple = faux.streamSimple as unknown as PiEngine["streamFn"];
	return {
		model: faux.getModel(),
		streamFn: ((model, context, options) => {
			seen.push(JSON.stringify(context));
			return streamSimple(model, context, options);
		}) as PiEngine["streamFn"],
	};
}

const ocrMarkdown = (page: number) => `OCR-ONLY page ${page} content: the time-dependent cable equation.`;

function fakeOcr(calls: { bytes: number; pageCount?: number }[] = []): OcrClient {
	return {
		async ocrPdf(data, options) {
			calls.push({ bytes: data.byteLength, pageCount: options?.pageCount });
			return {
				model: "mistral-ocr-latest",
				pages: [1, 2, 3].map((number) => ({ number, markdown: ocrMarkdown(number) })),
				pagesProcessed: 3,
			};
		},
	};
}

describe("pdf-reader × Mistral OCR", () => {
	const savedKey = process.env.MISTRAL_API_KEY;
	const savedHome = process.env.HOME;
	const savedProfile = process.env.USERPROFILE;
	// The source layer only reads inside the learner's home, so the fixture is
	// copied there (the pdf-reader source-path tests' fixture).
	let source: string;
	let home: string;

	before(() => {
		home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-pdf-ocr-home-")));
		source = path.join(home, "Course notes", "sample document.pdf");
		fs.mkdirSync(path.dirname(source), { recursive: true });
		fs.copyFileSync(FIXTURE, source);
		process.env.HOME = home;
		process.env.USERPROFILE = home;
	});

	after(() => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		if (savedProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = savedProfile;
		fs.rmSync(home, { recursive: true, force: true });
	});

	beforeEach(() => {
		process.env.MISTRAL_API_KEY = "test-key";
		mistralOcrOverride.current = fakeOcr();
	});

	afterEach(() => {
		mistralOcrOverride.current = undefined;
		if (savedKey === undefined) delete process.env.MISTRAL_API_KEY;
		else process.env.MISTRAL_API_KEY = savedKey;
	});

	it("OCRs the whole document once and every text tool reads that text", async () => {
		const calls: { bytes: number; pageCount?: number }[] = [];
		mistralOcrOverride.current = fakeOcr(calls);
		const activity: string[] = [];
		const seen: string[] = [];
		const engine = captureEngine(
			[
				fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "2" }, { id: "e1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("The equation is on page 2 (p. 2).")]),
			],
			seen,
		);
		const result = await runPdfReaderAgent(
			{ path: source, question: "where is the time-dependent solution?" },
			{ engine, onActivity: (line) => void activity.push(line) },
		);
		assert.equal(calls.length, 1, "one OCR call per job, not one per tool");
		assert.equal(calls[0]!.pageCount, 3);
		assert.ok(activity.some((line) => line.startsWith("ocr:")), "the job reports OCR");
		assert.match(result.brief, /page 2/);
		assert.deepEqual(result.pagesRead, [2]);
		// The triage readout announces the text source and its lengths.
		assert.match(seen[1]!, /Text source: Mistral OCR \(mistral-ocr-latest\)/);
		assert.match(seen[1]!, new RegExp(`p1: len=${ocrMarkdown(1).length}\\b`));
		// The extract delivered the OCR text, not the pdfjs layer.
		assert.match(seen[2]!, /OCR-ONLY page 2 content/);
	});

	it("searches the OCR text through the shared tool path and counts the hit as consultation", async () => {
		const calls: { bytes: number; pageCount?: number }[] = [];
		mistralOcrOverride.current = fakeOcr(calls);
		const seen: string[] = [];
		const engine = captureEngine(
			[
				fauxAssistantMessage([fauxToolCall("pdf_search", { query: "OCR-ONLY", literal: true }, { id: "s1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("The OCR-only text is on page 2 (p. 2).")]),
			],
			seen,
		);
		const result = await runPdfReaderAgent({ path: source, question: "where is the OCR-only text?" }, { engine });
		assert.equal(calls.length, 1, "the search reads the one OCR layer, not a second call");
		// Every page's OCR text carries the marker; the pdfjs layer has none of it.
		// (seen holds JSON, so the hit's line break is an escaped \n.)
		assert.match(seen[1]!, /=== Page 2, line 1 ===\\n>>> OCR-ONLY page 2 content/);
		assert.equal((seen[1]!.match(/OCR-ONLY page \d content/g) ?? []).length, 3);
		assert.deepEqual(result.pagesConsulted, [1, 2, 3]);
	});

	it("falls back to pdfjs text when OCR fails, and says why", async () => {
		mistralOcrOverride.current = {
			async ocrPdf() {
				throw new MistralOcrError("transient", "Mistral OCR network failure: ECONNRESET");
			},
		};
		const activity: string[] = [];
		const seen: string[] = [];
		const engine = captureEngine(
			[
				fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "3" }, { id: "e1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Water chemistry is on page 3 (p. 3).")]),
			],
			seen,
		);
		const result = await runPdfReaderAgent(
			{ path: source, question: "water?" },
			{ engine, onActivity: (line) => void activity.push(line) },
		);
		assert.ok(activity.some((line) => line.includes("ocr: unavailable") && line.includes("ECONNRESET")));
		assert.match(seen[2]!, /Chemistry/, "pdfjs extraction still delivered");
		assert.doesNotMatch(seen[1]!, /Text source: Mistral OCR/);
		assert.deepEqual(result.pagesRead, [3]);
	});

	it("never touches OCR without a Mistral key", async () => {
		delete process.env.MISTRAL_API_KEY;
		let called = 0;
		mistralOcrOverride.current = {
			async ocrPdf() {
				called++;
				throw new Error("unused");
			},
		};
		const seen: string[] = [];
		const engine = captureEngine(
			[
				fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "1" }, { id: "e1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Calculus is page 1 (p. 1).")]),
			],
			seen,
		);
		const result = await runPdfReaderAgent({ path: source, question: "calculus?" }, { engine });
		assert.equal(called, 0);
		assert.match(seen[1]!, /Calculus/, "pdfjs text");
		assert.deepEqual(result.pagesRead, [1]);
	});

	it("a revoked dispatch stops the read before any OCR request", async () => {
		const calls: { bytes: number; pageCount?: number }[] = [];
		mistralOcrOverride.current = fakeOcr(calls);
		const seen: string[] = [];
		const engine = { ...captureEngine([fauxAssistantMessage([fauxText("unused")])], seen), assertDispatch: () => { throw new DOMException("Registration revoked", "AbortError"); } };
		await assert.rejects(runPdfReaderAgent({ path: source, question: "calculus?" }, { engine }), (error: unknown) => error instanceof DOMException && error.name === "AbortError");
		assert.equal(calls.length, 0, "no OCR request after revocation");
	});

	it("a revocation while the document is read for OCR stops before the OCR request", async () => {
		const calls: { bytes: number; pageCount?: number }[] = [];
		mistralOcrOverride.current = fakeOcr(calls);
		const seen: string[] = [];
		const activity: string[] = [];
		let revoked = false;
		const engine = { ...captureEngine([fauxAssistantMessage([fauxText("unused")])], seen), assertDispatch: () => { if (revoked) throw new DOMException("Registration revoked", "AbortError"); } };
		await assert.rejects(
			runPdfReaderAgent({ path: source, question: "calculus?" }, { engine, onActivity: (line) => { activity.push(line); if (line === "ocr: reading the whole document (Mistral)") revoked = true; } }),
			(error: unknown) => error instanceof DOMException && error.name === "AbortError");
		assert.equal(calls.length, 0, "no OCR request after revocation");
	});
});
