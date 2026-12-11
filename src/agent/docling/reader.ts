import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PATHS } from "../../../config.ts";
import { convertPdf } from "../subagents/pdf-ops.ts";
import { blankPdfPages } from "./blank-pages.ts";
import { resolveDocling, type DoclingPlan, type DoclingResolution } from "./runtime.ts";
import { doclingServer, type DoclingServer } from "./server.ts";

/**
 * Docling as a PDF text source (owner decisions, 2026-12-10/11): the local
 * reader after Mistral OCR and before pdfjs. Whole documents only, converted
 * once and saved by content hash, so every later read of the same PDF is
 * instant. One conversion at a time (one GPU). A cancelled read kills the
 * server: docling-serve cannot cancel a running task.
 *
 * The model sometimes writes broken markup for a page (owner decision,
 * 2026-12-11: retry only the pages that fail). docling-serve then answers
 * partial_success with the other pages and names the bad one (page_no): only
 * that page is converted again. A failure that names no page halves the range
 * until the bad pages stand alone. A lone page gets PAGE_TRIES tries, then the
 * built-in extraction's text, and the result names it.
 */

/** docling-serve trims the blank lines around it, so the split matches the line itself. */
const PAGE_BREAK = "<!-- lh-docling-page-break -->";
const PAGE_BREAK_LINE = /^<!-- lh-docling-page-break -->$/m;
const CACHE_VERSION = 2;
/** Tries a single failing page gets on its own before built-in text replaces it. */
export const PAGE_TRIES = 3;

/** Docling ran but the model's output for the range could not be converted. */
export class DoclingConversionError extends Error {
	override name = "DoclingConversionError";
}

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
	/** Pages Docling failed on PAGE_TRIES times: their text is the built-in extraction's. */
	builtinPages: number[];
}

/** " Page 3 came from built-in extraction." for a result's builtinPages, or "". */
export function builtinPagesNote(pages: readonly number[]): string {
	if (pages.length === 0) return "";
	return pages.length === 1 ? ` Page ${pages[0]} came from built-in extraction.` : ` Pages ${pages.join(", ")} came from built-in extraction.`;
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

type Saved = { pages: DoclingPageText[]; builtinPages: number[] };

async function readCache(file: string, pageCount: number): Promise<Saved | null> {
	try {
		const value = JSON.parse(await fs.readFile(file, "utf8")) as { version?: unknown; pages?: unknown; builtinPages?: unknown };
		if (value.version !== CACHE_VERSION || !Array.isArray(value.pages) || value.pages.length !== pageCount) return null;
		const pages = value.pages.map((page: unknown, index) => {
			const record = page as { number?: unknown; markdown?: unknown };
			if (record?.number !== index + 1 || typeof record.markdown !== "string") throw new Error("bad page");
			return { number: index + 1, markdown: record.markdown };
		});
		const builtinPages = value.builtinPages;
		if (!Array.isArray(builtinPages) || !builtinPages.every((n) => Number.isInteger(n) && n >= 1 && n <= pageCount)) return null;
		return { pages, builtinPages };
	} catch {
		return null;
	}
}

async function writeCache(file: string, saved: Saved): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fs.writeFile(temp, JSON.stringify({ version: CACHE_VERSION, ...saved }));
	await fs.rename(temp, file);
}

export interface DoclingReaderDeps {
	resolve?: () => DoclingResolution;
	server?: () => DoclingServer;
	blankPages?: (data: Uint8Array, signal?: AbortSignal) => Promise<Set<number>>;
	/** The built-in extraction's Markdown per page, for pages Docling keeps failing on. */
	builtinText?: (data: Uint8Array, signal?: AbortSignal) => Promise<Map<number, string>>;
	cacheDir?: () => string;
}

async function builtinPdfText(data: Uint8Array, signal?: AbortSignal): Promise<Map<number, string>> {
	const conversion = await convertPdf(data.slice(), Number.MAX_SAFE_INTEGER, { signal });
	const text = new Map<number, string>();
	if (conversion.kind === "converted") for (const page of conversion.pages) text.set(page.number, page.kind === "text" ? page.markdown : "");
	return text;
}

export function createDoclingReader(deps: DoclingReaderDeps = {}): DoclingReader {
	const resolve = deps.resolve ?? doclingResolution;
	const server = deps.server ?? doclingServer;
	const blankPages = deps.blankPages ?? blankPdfPages;
	const builtinText = deps.builtinText ?? builtinPdfText;
	const cacheDir = deps.cacheDir ?? (() => path.join(/* turbopackIgnore: true */ PATHS.data, "cache", "docling"));
	let queue: Promise<unknown> = Promise.resolve();

	type Client = Parameters<Parameters<DoclingServer["use"]>[2]>[0]["client"];

	/** One docling-serve conversion of pages from..to, split per page. */
	/** The pages that converted, and the pages Docling named as failed (their text is missing). */
	type RangeResult = { pages: DoclingPageText[]; failed: number[]; reason: string };

	async function convertRange(client: Client, plan: DoclingPlan, data: Uint8Array, from: number, to: number, signal: AbortSignal | undefined): Promise<RangeResult> {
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
					page_range: [from, to],
				},
			},
		);
		const status = await client.waitForCompletion(job.taskId, { signal, pollIntervalMs: 1_000 });
		if (status.task_status !== "success") {
			throw new DoclingConversionError(`Docling failed: ${status.error_message || status.failure?.message || status.task_status}`);
		}
		const raw = await client.getRawResult<{ status?: string; errors?: Array<{ error_message?: string; page_no?: number | null }>; document?: { md_content?: string | null } }>(job.taskId, { signal });
		const reason = raw.errors?.map((error) => error.error_message).filter(Boolean).join("; ");
		const markdown = raw.document?.md_content ?? "";
		if (raw.status === "partial_success") {
			// Every error names its page and the other pages arrived: keep them, retry only those.
			const bad = new Set(raw.errors?.map((error) => error.page_no));
			const named = raw.errors?.length && [...bad].every((page) => Number.isInteger(page) && page! >= from && page! <= to);
			const pieces = named ? markdown.split(PAGE_BREAK_LINE) : [];
			if (named && pieces.length === to - from + 1 - bad.size) {
				const numbers = Array.from({ length: to - from + 1 }, (_, i) => from + i).filter((page) => !bad.has(page));
				return { pages: numbers.map((number, i) => ({ number, markdown: pieces[i]!.trim() })), failed: [...bad] as number[], reason: reason ?? "" };
			}
		}
		if (raw.status !== "success") {
			throw new DoclingConversionError(`Docling could not convert the document${reason ? `: ${reason}` : ` (${raw.status ?? "no status"})`}`);
		}
		return { pages: splitDoclingPages(markdown, to - from + 1).map((page) => ({ ...page, number: page.number + from - 1 })), failed: [], reason: "" };
	}

	async function convertNow(plan: DoclingPlan, data: Uint8Array, pageCount: number, signal: AbortSignal | undefined): Promise<DoclingDocumentText> {
		const docling = server();
		try {
			return await docling.use(plan, signal, async ({ client, device }) => {
				// Started beside the conversion; a render failure only means no override.
				const blank = blankPages(data, signal).catch(() => new Set<number>());
				blank.catch(() => {});
				const text = new Map<number, string>();
				const failed: number[] = [];
				let firstFailure: unknown;
				// A failing page Docling names is retried alone, PAGE_TRIES tries in all. A failure
				// that names no page halves the range until the bad pages stand alone.
				const read = async (from: number, to: number, tries: number): Promise<void> => {
					let result: RangeResult;
					try {
						result = await convertRange(client, plan, data, from, to, signal);
					} catch (error) {
						if (!(error instanceof DoclingConversionError) || signal?.aborted) throw error;
						firstFailure ??= error;
						if (from === to) {
							if (tries >= PAGE_TRIES) failed.push(from);
							else await read(from, to, tries + 1);
							return;
						}
						const middle = Math.floor((from + to) / 2);
						await read(from, middle, 1);
						await read(middle + 1, to, 1);
						return;
					}
					for (const page of result.pages) text.set(page.number, page.markdown);
					if (result.failed.length > 0) firstFailure ??= new DoclingConversionError(`Docling could not convert the document: ${result.reason}`);
					for (const page of result.failed) {
						if (from === to ? tries >= PAGE_TRIES : PAGE_TRIES <= 1) failed.push(page);
						else await read(page, page, from === to ? tries + 1 : 2);
					}
				};
				await read(1, pageCount, 1);
				if (failed.length === pageCount) throw firstFailure;
				if (failed.length > 0) {
					const builtin = await builtinText(data, signal);
					for (const number of failed) text.set(number, builtin.get(number) ?? "");
				}
				const empty = await blank;
				signal?.throwIfAborted();
				return {
					model: plan.label,
					pages: Array.from({ length: pageCount }, (_, index) => ({ number: index + 1, markdown: empty.has(index + 1) ? "" : text.get(index + 1) ?? "" })),
					pagesProcessed: pageCount,
					device: device(),
					cached: false,
					builtinPages: failed.sort((a, b) => a - b),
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
			if (saved) return { model: plan.label, ...saved, pagesProcessed: pageCount, device: null, cached: true };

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
				if (ready) return { model: plan.label, ...ready, pagesProcessed: pageCount, device: null, cached: true };
				const result = await convertNow(plan, data, pageCount, signal);
				await writeCache(file, { pages: result.pages, builtinPages: result.builtinPages }).catch(() => {});
				return result;
			} finally {
				// Release only after the previous turn, so order holds even when this one was cancelled while queued.
				void previous.finally(release);
			}
		},
	};
}

const defaultReader = createDoclingReader();
