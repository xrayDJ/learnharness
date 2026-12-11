/**
 * The notes import's PDF door (owner decisions, 2026-11-27 and 2026-12-10):
 * whole-document Mistral OCR when a Mistral key is configured, then Docling on
 * this computer when setup installed it, then pdfjs. A source that fails hands
 * over to the next and its reason rides along (never a silently worse import).
 *
 * Lives in the server layer because composition is a server concern: the
 * agent's pdf-ops module stays network-free. The plugin document converter has
 * its own provider-free chain (plugin-documents.ts).
 */

import type { PdfPage } from "../agent/subagents/pdf-markdown.ts";
import { convertPdf, pdfPageCount } from "../agent/subagents/pdf-ops.ts";
import { getMistralOcr, mistralOcrEnabled } from "../agent/subagents/mistral-ocr.ts";
import { mistralOcrAllowed } from "./mistral-ocr-setting.ts";
import { doclingEnabled, getDocling } from "../agent/docling/reader.ts";

export type ImportPdfConversion =
	| {
		kind: "converted";
		pages: PdfPage[];
		source: "mistral-ocr" | "docling" | "pdfjs";
		/** The model, when OCR or Docling produced the pages. */
		model?: string;
		/** Why Mistral OCR did not produce the pages. */
		ocrFailure?: string;
		/** Why Docling did not produce the pages (pdfjs fallback only). */
		doclingFailure?: string;
		/** Pages Docling kept failing on, whose text is the built-in extraction's. */
		builtinPages?: number[];
	}
	| { kind: "too-long"; pageCount: number }
	| { kind: "unreadable" };

function reason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function convertPdfForImport(
	data: Uint8Array,
	maxPages: number,
	options?: { signal?: AbortSignal },
): Promise<ImportPdfConversion> {
	const signal = options?.signal;
	let ocrFailure: string | undefined;
	let doclingFailure: string | undefined;
	const useOcr = mistralOcrEnabled() && mistralOcrAllowed();
	const useDocling = doclingEnabled();
	let pageCount: number | undefined;
	if (useOcr || useDocling) {
		try {
			// The page cap is checked before any model or network call — a
			// thousand-page book must be refused, not OCR'd.
			pageCount = await pdfPageCount(data, signal);
		} catch (error) {
			signal?.throwIfAborted();
			// pdfjs cannot open it either: let the pdfjs door classify it below.
			ocrFailure = useOcr ? reason(error) : undefined;
			doclingFailure = useDocling ? reason(error) : undefined;
		}
		if (pageCount !== undefined && pageCount > maxPages) return { kind: "too-long", pageCount };
	}
	if (useOcr && pageCount !== undefined) {
		try {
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
			ocrFailure = reason(error);
		}
	}
	if (useDocling && pageCount !== undefined) {
		try {
			const result = await getDocling().convertPdf(data, { pageCount, signal });
			return {
				kind: "converted",
				pages: result.pages.map((page) => page.markdown
					? { kind: "text", number: page.number, markdown: page.markdown }
					: { kind: "empty", number: page.number }),
				source: "docling",
				model: result.model,
				...(result.builtinPages.length ? { builtinPages: result.builtinPages } : {}),
				...(ocrFailure ? { ocrFailure } : {}),
			};
		} catch (error) {
			signal?.throwIfAborted();
			doclingFailure = reason(error);
		}
	}
	const pdf = await convertPdf(data, maxPages, { signal });
	if (pdf.kind !== "converted") return pdf;
	return {
		kind: "converted",
		pages: pdf.pages,
		source: "pdfjs",
		...(ocrFailure ? { ocrFailure } : {}),
		...(doclingFailure ? { doclingFailure } : {}),
	};
}
