import * as fs from "node:fs/promises";
import { builtinPagesNote, doclingEnabled, getDocling } from "../docling/reader.ts";
import { getMistralOcr, mistralOcrEnabled } from "./mistral-ocr.ts";
import { pdfPageCount } from "./pdf-ops.ts";

/**
 * A whole-document text layer for the PDF text tools (owner decisions,
 * 2026-11-27 and 2026-12-10): Mistral OCR when the caller may use it and a key
 * is set, then Docling on this computer when setup installed it. Null means
 * pdfjs stays the text source. A failing source hands over to the next and
 * names its reason in the activity line; cancellation is never disguised as a
 * failure.
 */

export interface PdfTextLayer {
	pages: Map<number, string>;
	pageCount: number;
	model: string;
	source: "mistral-ocr" | "docling";
	/** Docling only: pages whose text is the built-in extraction's. */
	builtinPages?: number[];
}

export interface PdfTextLayerOptions {
	/** The pdf job may use Mistral; the researcher's tools stay provider-free. */
	mistral: boolean;
	signal?: AbortSignal;
	onActivity?: (line: string) => void;
	/** The job's dispatch authority: a revoked job dispatches no new OCR or Docling work. */
	assertCurrent?: () => void;
}

function reason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function readPdfTextLayer(pdfPath: string, options: PdfTextLayerOptions): Promise<PdfTextLayer | null> {
	const { signal, onActivity, assertCurrent } = options;
	const useOcr = options.mistral && mistralOcrEnabled();
	const useDocling = doclingEnabled();
	if (!useOcr && !useDocling) return null;
	let bytes: Uint8Array;
	let pageCount: number;
	try {
		// pdfjs refuses a Node Buffer: hand it a plain Uint8Array.
		bytes = new Uint8Array(await fs.readFile(pdfPath));
		pageCount = await pdfPageCount(bytes, signal);
	} catch (error) {
		signal?.throwIfAborted();
		onActivity?.(`ocr: unavailable — using pdfjs text (${reason(error)})`);
		return null;
	}

	if (useOcr) {
		try {
			onActivity?.("ocr: reading the whole document (Mistral)");
			assertCurrent?.();
			const result = await getMistralOcr().ocrPdf(bytes, { pageCount, signal });
			onActivity?.(`ocr: ${result.pagesProcessed} page(s) via ${result.model}`);
			return {
				pages: new Map(result.pages.map((page) => [page.number, page.markdown])),
				pageCount,
				model: result.model,
				source: "mistral-ocr",
			};
		} catch (error) {
			signal?.throwIfAborted();
			assertCurrent?.();
			onActivity?.(useDocling ? `ocr: Mistral unavailable (${reason(error)})` : `ocr: unavailable — using pdfjs text (${reason(error)})`);
		}
	}

	if (useDocling) {
		try {
			onActivity?.("ocr: reading the whole document (Docling)");
			assertCurrent?.();
			const result = await getDocling().convertPdf(bytes, { pageCount, signal });
			onActivity?.(`ocr: ${result.pagesProcessed} page(s) via ${result.model}${result.cached ? " (saved copy)" : ""}${builtinPagesNote(result.builtinPages)}`);
			return {
				pages: new Map(result.pages.map((page) => [page.number, page.markdown])),
				pageCount,
				model: result.model,
				source: "docling",
				builtinPages: result.builtinPages,
			};
		} catch (error) {
			signal?.throwIfAborted();
			assertCurrent?.();
			onActivity?.(`ocr: Docling unavailable, using pdfjs text (${reason(error)})`);
		}
	}
	return null;
}

/** The pdf_info line that names a text layer's source. */
export function textLayerSourceLine(layer: PdfTextLayer): string {
	return layer.source === "docling"
		? `Text source: Docling (${layer.model}); pdf_render still shows figures and layout.${builtinPagesNote(layer.builtinPages ?? [])}`
		: `Text source: Mistral OCR (${layer.model}) — page text is OCR of the whole document; pdf_render still shows figures and layout.`;
}
