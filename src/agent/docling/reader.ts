import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PATHS } from "../../../config.ts";
import { blankPdfPages } from "./blank-pages.ts";
import { resolveDocling, type DoclingPlan, type DoclingResolution } from "./runtime.ts";
import { doclingServer, type DoclingServer } from "./server.ts";

/**
 * Docling as a PDF text source (owner decisions, 2026-12-10/11): the local
 * reader after Mistral OCR and before pdfjs. Whole documents only, converted
 * once and saved by content hash, so every later read of the same PDF is
 * instant. One conversion at a time (one GPU). A cancelled read kills the
 * server: docling-serve cannot cancel a running task.
 */

/** docling-serve trims the blank lines around it, so the split matches the line itself. */
const PAGE_BREAK = "<!-- lh-docling-page-break -->";
const PAGE_BREAK_LINE = /^<!-- lh-docling-page-break -->$/m;
const CACHE_VERSION = 1;

export interface DoclingPageText {
	/** 1-based page number. */
	number: number;
	markdown: string;
}

export interface DoclingDocumentText {
	/** The model's display name (e.g. "Granite Docling V2 500M"). */
	model: string;
	pages: DoclingPageText[];
	pagesProcessed: number;
	/** The device docling-serve reported ("cuda:0", "cpu"), when it converted now. */
	device: string | null;
	/** True when the pages came from the saved copy of an earlier conversion. */
	cached: boolean;
}

export interface DoclingReader {
	convertPdf(data: Uint8Array, options: { pageCount: number; signal?: AbortSignal }): Promise<DoclingDocumentText>;
}

/** Test seam (the mistralOcrOverride precedent): undefined in production. */
export const doclingOverride: { current?: DoclingReader; enabled?: boolean } = {};

export function doclingResolution(): DoclingResolution {
	return resolveDocling({ dataDir: PATHS.data, env: process.env });
}

/** Docling is a text source when setup installed it and LH_DOCLING isn't 0. */
export function doclingEnabled(): boolean {
	if (doclingOverride.current) return doclingOverride.enabled ?? true;
	return doclingResolution().kind === "ready";
}

export function getDocling(): DoclingReader {
	return doclingOverride.current ?? defaultReader;
}

/** Split docling's Markdown into one entry per page, in order. */
export function splitDoclingPages(markdown: string, pageCount: number): DoclingPageText[] {
	const parts = markdown.split(PAGE_BREAK_LINE);
	if (parts.length !== pageCount) {
		throw new Error(`Docling returned ${parts.length} page(s) for a ${pageCount}-page document`);
	}
	return parts.map((part, index) => ({ number: index + 1, markdown: part.trim() }));
}

function cachePath(cacheDir: string, plan: DoclingPlan, data: Uint8Array): string {
	const hash = createHash("sha256").update(data).digest("hex");
	return path.join(/* turbopackIgnore: true */ cacheDir, plan.preset, `${hash}.json`);
}

async function readCache(file: string, pageCount: number): Promise<DoclingPageText[] | null> {
	try {
		const value = JSON.parse(await fs.readFile(file, "utf8")) as { version?: unknown; pages?: unknown };
		if (value.version !== CACHE_VERSION || !Array.isArray(value.pages) || value.pages.length !== pageCount) return null;
		const pages = value.pages.map((page: unknown, index) => {
			const record = page as { number?: unknown; markdown?: unknown };
			if (record?.number !== index + 1 || typeof record.markdown !== "string") throw new Error("bad page");
			return { number: index + 1, markdown: record.markdown };
		});
		return pages;
	} catch {
		return null;
	}
}

async function writeCache(file: string, pages: DoclingPageText[]): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fs.writeFile(temp, JSON.stringify({ version: CACHE_VERSION, pages }));
	await fs.rename(temp, file);
}

export interface DoclingReaderDeps {
	resolve?: () => DoclingResolution;
	server?: () => DoclingServer;
	blankPages?: (data: Uint8Array, signal?: AbortSignal) => Promise<Set<number>>;
	cacheDir?: () => string;
}

export function createDoclingReader(deps: DoclingReaderDeps = {}): DoclingReader {
	const resolve = deps.resolve ?? doclingResolution;
	const server = deps.server ?? doclingServer;
	const blankPages = deps.blankPages ?? blankPdfPages;
	const cacheDir = deps.cacheDir ?? (() => path.join(/* turbopackIgnore: true */ PATHS.data, "cache", "docling"));
	let queue: Promise<unknown> = Promise.resolve();

	async function convertNow(plan: DoclingPlan, data: Uint8Array, pageCount: number, signal: AbortSignal | undefined): Promise<DoclingDocumentText> {
		const docling = server();
		try {
			return await docling.use(plan, signal, async ({ client, device }) => {
				// Started beside the conversion; a render failure only means no override.
				const blank = blankPages(data, signal).catch(() => new Set<number>());
				blank.catch(() => {});
				const job = await client.submitBinary(
					{ data: data.slice(), filename: "document.pdf", contentType: "application/pdf" },
					{
						target: { kind: "inbody" },
						signal,
						options: {
							to_formats: ["md"],
							pipeline: "vlm",
							vlm_pipeline_preset: plan.preset,
							image_export_mode: "placeholder",
							md_page_break_placeholder: PAGE_BREAK,
							page_range: [1, pageCount],
						},
					},
				);
				const status = await client.waitForCompletion(job.taskId, { signal, pollIntervalMs: 1_000 });
				if (status.task_status !== "success") {
					throw new Error(`Docling failed: ${status.error_message || status.failure?.message || status.task_status}`);
				}
				const raw = await client.getRawResult<{ status?: string; errors?: Array<{ error_message?: string }>; document?: { md_content?: string | null } }>(job.taskId, { signal });
				if (raw.status !== "success") {
					const reason = raw.errors?.map((error) => error.error_message).filter(Boolean).join("; ");
					throw new Error(`Docling could not convert the document${reason ? `: ${reason}` : ` (${raw.status ?? "no status"})`}`);
				}
				const pages = splitDoclingPages(raw.document?.md_content ?? "", pageCount);
				const empty = await blank;
				signal?.throwIfAborted();
				return {
					model: plan.label,
					pages: pages.map((page) => (empty.has(page.number) ? { ...page, markdown: "" } : page)),
					pagesProcessed: pageCount,
					device: device(),
					cached: false,
				};
			});
		} catch (error) {
			// The conversion keeps the GPU busy after we stop waiting: kill it.
			if (signal?.aborted) docling.stop();
			throw error;
		}
	}

	return {
		async convertPdf(data, { pageCount, signal }) {
			signal?.throwIfAborted();
			const resolution = resolve();
			if (resolution.kind !== "ready") {
				throw new Error(resolution.kind === "disabled" ? "Docling is turned off (LH_DOCLING=0)"
					: resolution.kind === "not-installed" ? "Docling is not installed"
					: `Docling is not usable: ${resolution.reason}`);
			}
			const plan = resolution.plan;
			const file = cachePath(cacheDir(), plan, data);
			const saved = await readCache(file, pageCount);
			if (saved) return { model: plan.label, pages: saved, pagesProcessed: pageCount, device: null, cached: true };

			// One conversion at a time; a read cancelled while queued never runs.
			const previous = queue;
			let release!: () => void;
			queue = new Promise<void>((resolveTurn) => { release = resolveTurn; });
			try {
				await new Promise<void>((resolveTurn, reject) => {
					const onAbort = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
					signal?.addEventListener("abort", onAbort, { once: true });
					previous.then(() => resolveTurn(), () => resolveTurn()).finally(() => signal?.removeEventListener("abort", onAbort));
				});
				signal?.throwIfAborted();
				// The same PDF may have finished while this one waited.
				const ready = await readCache(file, pageCount);
				if (ready) return { model: plan.label, pages: ready, pagesProcessed: pageCount, device: null, cached: true };
				const result = await convertNow(plan, data, pageCount, signal);
				await writeCache(file, result.pages).catch(() => {});
				return result;
			} finally {
				// Release only after the previous turn, so order holds even when this one was cancelled while queued.
				void previous.finally(release);
			}
		},
	};
}

const defaultReader = createDoclingReader();
