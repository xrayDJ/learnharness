import { openPdfBytes } from "../subagents/pdf-ops.ts";

/**
 * Pages on which nothing is drawn (owner decision, 2026-12-11). Granite Docling
 * invents text for a truly empty page ("**Notes:**"), so those pages get empty
 * text whatever Docling said. "Nothing drawn" is judged on a tiny render, not
 * on the text layer or image count: vector diagrams, outlined text and form
 * annotations carry content without either.
 */

const BLANK_DPI = 20;
/** A channel this light counts as paper (antialiasing of a faint mark stays below it). */
const PAPER = 250;

export async function blankPdfPages(data: Uint8Array, signal?: AbortSignal): Promise<Set<number>> {
	const { createCanvas } = await import("@napi-rs/canvas");
	// pdfjs may take ownership of the buffer: never hand it the caller's bytes.
	const opened = await openPdfBytes(data.slice(), signal);
	const blank = new Set<number>();
	try {
		for (let number = 1; number <= opened.doc.numPages; number++) {
			signal?.throwIfAborted();
			const page = await opened.doc.getPage(number);
			const viewport = page.getViewport({ scale: BLANK_DPI / 72 });
			const width = Math.max(1, Math.ceil(viewport.width));
			const height = Math.max(1, Math.ceil(viewport.height));
			const canvas = createCanvas(width, height);
			const context = canvas.getContext("2d");
			await page.render({
				canvasContext: context as unknown as CanvasRenderingContext2D,
				canvas: canvas as unknown as HTMLCanvasElement,
				viewport,
			}).promise;
			if (allPaper(context.getImageData(0, 0, width, height).data)) blank.add(number);
			page.cleanup();
		}
	} finally {
		await opened.task.destroy().catch(() => {});
	}
	return blank;
}

function allPaper(pixels: Uint8ClampedArray): boolean {
	for (let i = 0; i < pixels.length; i += 4) {
		if (pixels[i + 3] === 0) continue;
		if (pixels[i]! < PAPER || pixels[i + 1]! < PAPER || pixels[i + 2]! < PAPER) return false;
	}
	return true;
}
