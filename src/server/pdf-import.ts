/**
 * The notes import's PDF door (owner decision, 2026-11-27): whole-document
 * Mistral OCR when a Mistral key is configured, pdfjs when it is not — or
 * when the OCR call fails, in which case the caller still gets the local text
 * plus the reason (never a silently worse import).
 *
 * Lives in the server layer because composition is a server concern: the
 * agent's pdf-ops module stays network-free, and the plugin document
 * converter keeps its provider-free contract (plugin uploads are NOT routed
 * here).
 */

import type { PdfPage } from "../agent/subagents/pdf-markdown.ts";
import { convertPdf, pdfPageCount } from "../agent/subagents/pdf-ops.ts";
import { getMistralOcr, mistralOcrEnabled } from "../agent/subagents/mistral-ocr.ts";

export type ImportPdfConversion =
	| {
		kind: "converted";
		pages: PdfPage[];
		source: "mistral-ocr" | "pdfjs";
		/** The OCR model, when OCR produced the pages. */
		model?: string;
		/** Why OCR did not produce the pages (pdfjs fallback only). */
		ocrFailure?: string;
	}
	| { kind: "too-long"; pageCount: number }
	| { kind: "unreadable" };

export async function convertPdfForImport(
	data: Uint8Array,
	maxPages: number,
	options?: { signal?: AbortSignal },
): Promise<ImportPdfConversion> {
	const signal = options?.signal;
	let ocrFailure: string | undefined;
	if (mistralOcrEnabled()) {
		try {
			// The page cap is checked before any model or network call — a
			// thousand-page book must be refused, not OCR'd.
			const pageCount = await pdfPageCount(data, signal);
			if (pageCount > maxPages) return { kind: "too-long", pageCount };
			const result = await getMistralOcr().ocrPdf(data, { pageCount, signal });
			return {
				kind: "converted",
				pages: result.pages.map((page) => ({ kind: "text", number: page.number, markdown: page.markdown })),
				source: "mistral-ocr",
				model: result.model,
			};
		} catch (error) {
			// Cancellation is never disguised as an OCR failure.
			signal?.throwIfAborted();
			ocrFailure = error instanceof Error ? error.message : String(error);
		}
	}
	const pdf = await convertPdf(data, maxPages, { signal });
	if (pdf.kind !== "converted") return pdf;
	return { kind: "converted", pages: pdf.pages, source: "pdfjs", ...(ocrFailure ? { ocrFailure } : {}) };
}
