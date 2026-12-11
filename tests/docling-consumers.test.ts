/**
 * Docling in the four PDF text consumers (owner decisions, 2026-12-10/11):
 * - notes import and the pdf job: Mistral OCR → Docling → pdfjs;
 * - researcher web PDFs and plugin uploads (provider-free): Docling → pdfjs,
 *   the researcher converting in the background (its tools are cut off at 30 s).
 * Every fallback names its reason. Docling itself is faked through its
 * override seam; docling-server.test.ts covers the reader and the server.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import { runPdfReaderAgent } from "../src/agent/subagents/pdf-reader.ts";
import { MistralOcrError, mistralOcrOverride } from "../src/agent/subagents/mistral-ocr.ts";
import { doclingOverride, type DoclingReader } from "../src/agent/docling/reader.ts";
import { POST } from "../app/api/graph/import/route.ts";
import { extraction } from "../src/server/index.ts";
import { createPluginDocumentConverter } from "../src/server/plugin-documents.ts";
import { createPdfReadTools } from "../src/agent/tools/pdf-read.ts";
import { safeFetchOverride } from "../src/agent/tools/safe-fetch.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "sample-3page.pdf");
const doclingPage = (n: number) => `DOCLING page ${n}: $\\nabla \\cdot E = \\rho$`;

function fakeDocling(calls: Array<{ pageCount: number }> = []): DoclingReader {
	return {
		async convertPdf(_data, { pageCount }) {
			calls.push({ pageCount });
			return {
				model: "Granite Docling V2 500M",
				pages: Array.from({ length: pageCount }, (_, i) => ({ number: i + 1, markdown: doclingPage(i + 1) })),
				pagesProcessed: pageCount,
				device: "cuda:0",
				cached: false,
				builtinPages: [],
			};
		},
	};
}
const failingDocling: DoclingReader = { async convertPdf() { throw new Error("docling-serve stopped while starting (SIGABRT)"); } };

const savedKey = process.env.MISTRAL_API_KEY;
afterEach(() => {
	doclingOverride.current = undefined;
	doclingOverride.enabled = undefined;
	mistralOcrOverride.current = undefined;
	if (savedKey === undefined) delete process.env.MISTRAL_API_KEY;
	else process.env.MISTRAL_API_KEY = savedKey;
});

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

describe("pdf job × Docling", () => {
	const savedHome = process.env.HOME;
	const savedProfile = process.env.USERPROFILE;
	let source: string;
	let home: string;
	before(() => {
		home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-pdf-docling-home-")));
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

	const steps = () => [
		fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "2" }, { id: "e1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Gauss's law is on page 2 (p. 2).")]),
	];

	it("without a Mistral key, reads the whole document once with Docling and every text tool uses it", async () => {
		delete process.env.MISTRAL_API_KEY;
		const calls: Array<{ pageCount: number }> = [];
		doclingOverride.current = fakeDocling(calls);
		const activity: string[] = [];
		const seen: string[] = [];
		const result = await runPdfReaderAgent({ path: source, question: "Gauss?" }, { engine: captureEngine(steps(), seen), onActivity: (line) => void activity.push(line) });
		assert.deepEqual(calls, [{ pageCount: 3 }]);
		assert.ok(activity.includes("ocr: reading the whole document (Docling)"));
		assert.ok(activity.includes("ocr: 3 page(s) via Granite Docling V2 500M"));
		assert.match(seen[1]!, /Text source: Docling \(Granite Docling V2 500M\); pdf_render still shows figures and layout\./);
		assert.match(seen[2]!, /DOCLING page 2/);
		assert.deepEqual(result.pagesRead, [2]);
	});

	it("with a key, Docling takes over when Mistral OCR fails", async () => {
		process.env.MISTRAL_API_KEY = "test-key";
		mistralOcrOverride.current = { async ocrPdf() { throw new MistralOcrError("transient", "Mistral OCR network failure: ECONNRESET"); } };
		doclingOverride.current = fakeDocling();
		const activity: string[] = [];
		const seen: string[] = [];
		await runPdfReaderAgent({ path: source, question: "Gauss?" }, { engine: captureEngine(steps(), seen), onActivity: (line) => void activity.push(line) });
		assert.ok(activity.includes("ocr: Mistral unavailable (Mistral OCR network failure: ECONNRESET)"));
		assert.match(seen[2]!, /DOCLING page 2/);
	});

	it("with Mistral OCR turned off in Settings, a keyed job goes straight to Docling", async () => {
		process.env.MISTRAL_API_KEY = "test-key";
		let ocrCalls = 0;
		mistralOcrOverride.current = { async ocrPdf() { ocrCalls++; throw new Error("unused"); } };
		doclingOverride.current = fakeDocling();
		const seen: string[] = [];
		await runPdfReaderAgent({ path: source, question: "Gauss?" }, { engine: captureEngine(steps(), seen), mistralOcr: false });
		assert.equal(ocrCalls, 0);
		assert.match(seen[2]!, /DOCLING page 2/);
	});

	it("falls back to pdfjs text when Docling fails, and says why", async () => {
		delete process.env.MISTRAL_API_KEY;
		doclingOverride.current = failingDocling;
		const activity: string[] = [];
		const seen: string[] = [];
		await runPdfReaderAgent({ path: source, question: "chemistry?" }, { engine: captureEngine(steps(), seen), onActivity: (line) => void activity.push(line) });
		assert.ok(activity.includes("ocr: Docling unavailable, using pdfjs text (docling-serve stopped while starting (SIGABRT))"));
		assert.doesNotMatch(seen[1]!, /Text source: Docling/);
		assert.doesNotMatch(seen[2]!, /DOCLING/);
	});
});

describe("notes import × Docling", () => {
	const originalImport = extraction.importNotes;
	const captured: string[] = [];
	beforeEach(() => {
		captured.length = 0;
		extraction.importNotes = async ({ text }) => { captured.push(text); return { nodes: 0, chains: 0 }; };
	});
	after(() => { extraction.importNotes = originalImport; });

	async function importOne(bytes: Uint8Array<ArrayBuffer>) {
		const form = new FormData();
		form.append("files", new File([bytes], "lecture.pdf", { type: "application/pdf" }));
		const response = await POST(new Request("http://localhost/api/graph/import", { method: "POST", body: form }));
		const { results } = await response.json();
		return results[0] as { ok: boolean; error?: string; notice?: string };
	}
	const scan = () => tinyPdf([{ image: true }, { image: true }]);
	const text = () => tinyPdf([{ runs: [{ text: "Local extraction text about integrals", x: 72, y: 700, size: 12 }] }]);

	it("without a key, a scanned PDF is read on this computer", async () => {
		delete process.env.MISTRAL_API_KEY;
		doclingOverride.current = fakeDocling();
		const result = await importOne(scan());
		assert.equal(result.ok, true);
		assert.equal(result.notice, "Read on this computer with Granite Docling V2 500M.");
		assert.match(captured[0]!, /--- Page 2 ---\n\nDOCLING page 2/);
	});

	it("names the pages that came from built-in extraction", async () => {
		delete process.env.MISTRAL_API_KEY;
		const inner = fakeDocling();
		doclingOverride.current = { async convertPdf(data, options) { return { ...(await inner.convertPdf(data, options)), builtinPages: [2] }; } };
		const result = await importOne(scan());
		assert.equal(result.notice, "Read on this computer with Granite Docling V2 500M. Page 2 came from built-in extraction.");
	});

	it("names a failed Mistral OCR when Docling read the PDF instead", async () => {
		process.env.MISTRAL_API_KEY = "test-key";
		mistralOcrOverride.current = { async ocrPdf() { throw new MistralOcrError("auth", "Mistral OCR key rejected (401)"); } };
		doclingOverride.current = fakeDocling();
		const result = await importOne(scan());
		assert.equal(result.notice, "Read on this computer with Granite Docling V2 500M. Mistral OCR was unavailable (Mistral OCR key rejected (401)).");
	});

	it("falls back to built-in extraction, naming every failure", async () => {
		process.env.MISTRAL_API_KEY = "test-key";
		mistralOcrOverride.current = { async ocrPdf() { throw new MistralOcrError("transient", "ECONNRESET"); } };
		doclingOverride.current = failingDocling;
		const result = await importOne(text());
		assert.equal(result.notice, "Scanned pages may have errors. Mistral OCR was unavailable (ECONNRESET). Docling was unavailable (docling-serve stopped while starting (SIGABRT)). Text came from built-in extraction.");
		assert.match(captured[0]!, /Local extraction text about integrals/);
	});
});

describe("plugin documents × Docling", () => {
	const upload = (bytes: Uint8Array<ArrayBuffer>) => {
		const form = new FormData();
		form.append("file", new File([bytes], "deck.pdf"));
		return new Request("http://localhost/documents", { method: "POST", body: form });
	};

	it("reads PDFs with Docling on this computer, without any provider", async () => {
		const service = createPluginDocumentConverter({
			convertPdf: async () => { throw new Error("pdfjs must not run"); },
			docling: { enabled: () => true, reader: () => fakeDocling() },
		});
		const result = await service.convert(upload(tinyPdf([{ image: true }])), new AbortController().signal);
		assert.equal(result.markdown, `--- Page 1 ---\n\n${doclingPage(1)}`);
		assert.deepEqual(result.notices, ["PDF read on this computer with Granite Docling V2 500M."]);
	});

	it("falls back to pdfjs when Docling fails, naming why", async () => {
		const service = createPluginDocumentConverter({ docling: { enabled: () => true, reader: () => failingDocling } });
		const result = await service.convert(upload(tinyPdf([{ runs: [{ text: "Born digital", x: 72, y: 700 }] }])), new AbortController().signal);
		assert.match(result.markdown, /Born digital/);
		assert.ok(result.notices.includes("Docling was unavailable (docling-serve stopped while starting (SIGABRT))."));
	});

	it("keeps the old refusal when Docling isn't installed", async () => {
		const service = createPluginDocumentConverter({ docling: { enabled: () => false, reader: () => failingDocling } });
		await assert.rejects(service.convert(upload(tinyPdf([{ image: true }])), new AbortController().signal), /OCR is not supported/);
	});
});

describe("researcher web PDFs × Docling", () => {
	const PDF = tinyPdf([{ runs: [{ text: "pdfjs page one", x: 72, y: 700 }] }, { runs: [{ text: "pdfjs page two theorem", x: 72, y: 700 }] }]);
	const dirs: string[] = [];
	after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

	it("converts in the background and uses pdfjs text until Docling is ready, saying which", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-research-docling-"));
		dirs.push(dir);
		let release!: () => void;
		const ready = new Promise<void>((resolve) => { release = resolve; });
		const inner = fakeDocling();
		doclingOverride.current = { async convertPdf(data, options) { await ready; return inner.convertPdf(data, options); } };
		safeFetchOverride.current = (async () => new Response(PDF.slice().buffer as ArrayBuffer, { headers: { "content-type": "application/pdf" } })) as typeof fetch;
		try {
			const tools = createPdfReadTools(dir);
			const fetched = await tools.web_fetch_pdf!.execute!("f", { url: "https://example.com/paper.pdf" });
			const pdfPath = (fetched as { details: { path: string } }).details.path;

			const early = JSON.stringify((await tools.pdf_extract!.execute!("e1", { path: pdfPath, pages: "2" })).details);
			assert.match(early, /\[Text source: built-in extraction; Docling is still converting this PDF\]/);
			assert.match(early, /pdfjs page two/);

			release();
			await new Promise((resolve) => setTimeout(resolve, 50));
			const late = JSON.stringify((await tools.pdf_extract!.execute!("e2", { path: pdfPath, pages: "2" })).details);
			assert.match(late, /\[Text source: Docling \(Granite Docling V2 500M\)\]/);
			assert.match(late, /DOCLING page 2/);
			const search = (await tools.pdf_search!.execute!("s", { path: pdfPath, query: "nabla" })).details as { hits: Array<{ page: number }>; text_source: string };
			assert.deepEqual(search.hits.map((hit) => hit.page), [1, 2]);
			assert.equal(search.text_source, "Docling (Granite Docling V2 500M)");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("says nothing about Docling when it isn't installed", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-research-docling-"));
		dirs.push(dir);
		doclingOverride.current = fakeDocling();
		doclingOverride.enabled = false;
		safeFetchOverride.current = (async () => new Response(PDF.slice().buffer as ArrayBuffer, { headers: { "content-type": "application/pdf" } })) as typeof fetch;
		try {
			const tools = createPdfReadTools(dir);
			const fetched = await tools.web_fetch_pdf!.execute!("f", { url: "https://example.com/paper.pdf" });
			const pdfPath = (fetched as { details: { path: string } }).details.path;
			const extract = JSON.stringify((await tools.pdf_extract!.execute!("e", { path: pdfPath, pages: "1" })).details);
			assert.doesNotMatch(extract, /Text source/);
		} finally {
			safeFetchOverride.current = undefined;
		}
	});
});
