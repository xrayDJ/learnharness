/**
 * Mistral document OCR (owner decision, 2026-11-27): the PDF TEXT source
 * whenever a Mistral key is configured — the pdf-reader and the notes import
 * read whole documents through /v1/ocr instead of pdfjs, with pdfjs as the
 * fallback. The researcher's web-PDF tools and the plugin document converter
 * stay pdfjs-only (plugin uploads keep their provider-free contract).
 *
 * Wire facts (docs.mistral.ai/api/endpoint/ocr, files):
 * - POST /v1/ocr {model, document, pages?, table_format?, include_blocks?,
 *   include_image_base64?} → {model, pages: [{index, markdown, …}], usage_info}.
 *   `pages` is 0-based; the document is the WHOLE file, so selecting pages does
 *   NOT shrink the payload.
 * - The document is either a document_url (a data: URL for bytes we hold) or a
 *   {file_id} after POST /v1/files (multipart, purpose=ocr). Base64 inflates
 *   bytes 4/3, so files above the encoded-body cap ride the Files API.
 *
 * Failure policy (owner-approved): 401/403 → no retry (OCR is off for the
 * run); 400/422 → no retry (bad request/unreadable document); 413 → the body
 * is too large (data URL → move to Files; file_id → bisect the page
 * selection); 429/5xx/network/timeout → retry with backoff, then bisect the
 * page selection so one poisoned page cannot fail the whole document.
 *
 * Server-side only: reads process.env.MISTRAL_API_KEY directly, like every
 * other provider consumer (the auth-keys seam reflects file-saved keys into
 * env at boot and on save).
 */

/** The API's per-document limit, measured on the JSON body WE send (a data
 *  URL's base64 payload plus the request envelope). */
export const MAX_OCR_REQUEST_BYTES = 50 * 1024 * 1024;
export const MISTRAL_OCR_BASE_URL = "https://api.mistral.ai";
export const MISTRAL_OCR_MODEL = "mistral-ocr-latest";
/** Response-header + body deadline for one OCR request. */
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 3;
const MAX_ERROR_BODY_CHARS = 300;

export interface OcrPageText {
	/** 1-based page number (the API's `index` is 0-based). */
	number: number;
	markdown: string;
}

export interface OcrDocumentText {
	model: string;
	pages: OcrPageText[];
	pagesProcessed: number;
}

export interface OcrImageText {
	/** The image's text, markdown image references removed — "" when it has none. */
	ocrText: string;
	/** The annotation's two fields as one text, or null when the response has none. */
	description: string | null;
	model: string;
}

export interface OcrRequestOptions {
	/** Page selection (1-based). Absent = every page. */
	pages?: number[];
	/** Page count, needed to bisect a failed selection. */
	pageCount?: number;
	signal?: AbortSignal;
}

export interface OcrClient {
	ocrPdf(data: Uint8Array, options?: OcrRequestOptions): Promise<OcrDocumentText>;
}

/** The live client: the PDF operation plus the one-image operation. */
export interface MistralOcrClient extends OcrClient {
	ocrImage(
		data: Uint8Array,
		mimeType: "image/png" | "image/jpeg",
		options?: { signal?: AbortSignal },
	): Promise<OcrImageText>;
}

export type MistralOcrFailureKind = "auth" | "invalid" | "too-large" | "transient";

export class MistralOcrError extends Error {
	readonly kind: MistralOcrFailureKind;
	readonly status: number | undefined;

	constructor(kind: MistralOcrFailureKind, message: string, status?: number) {
		super(message);
		this.name = "MistralOcrError";
		this.kind = kind;
		this.status = status;
	}
}

/** Test seam (the headlessOverride precedent): undefined in production. */
export const mistralOcrOverride: { current?: Partial<MistralOcrClient> } = {};

function apiKey(): string {
	const key = process.env.MISTRAL_API_KEY?.trim();
	if (!key) throw new MistralOcrError("auth", "Mistral OCR needs MISTRAL_API_KEY.");
	return key;
}

/** OCR is on when a Mistral key exists. LH_MISTRAL_OCR=0 is the escape hatch
 *  (a workspace using pdfjs text on purpose, or a key without OCR access). */
export function mistralOcrEnabled(): boolean {
	if (process.env.LH_MISTRAL_OCR === "0") return false;
	return Boolean(process.env.MISTRAL_API_KEY?.trim());
}

export function mistralOcrModel(): string {
	return process.env.LH_MISTRAL_OCR_MODEL?.trim() || MISTRAL_OCR_MODEL;
}

/** Encoded size of a Uint8Array as base64 — the number that hits the cap. */
function base64Size(bytes: number): number {
	return Math.ceil(bytes / 3) * 4;
}

function classify(status: number): MistralOcrFailureKind {
	if (status === 401 || status === 403) return "auth";
	if (status === 413) return "too-large";
	if (status === 400 || status === 404 || status === 422) return "invalid";
	return "transient";
}

async function errorFrom(response: Response): Promise<MistralOcrError> {
	let detail = "";
	try {
		detail = (await response.text()).trim().slice(0, MAX_ERROR_BODY_CHARS);
	} catch { /* the status is the message when the body is gone */ }
	const kind = classify(response.status);
	const label = kind === "auth" ? "Mistral OCR key rejected"
		: kind === "too-large" ? "Mistral OCR document too large"
		: kind === "invalid" ? "Mistral OCR request rejected"
		: "Mistral OCR request failed";
	return new MistralOcrError(kind, `${label} (${response.status})${detail ? `: ${detail}` : ""}`, response.status);
}

function abortError(): Error {
	const error = new Error("aborted");
	(error as Error & { name: string }).name = "AbortError";
	return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw abortError();
}

/** One request deadline, combined with the caller's cancellation. */
function deadline(signal: AbortSignal | undefined): AbortSignal {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function fetchBody(
	url: string,
	init: RequestInit,
	signal: AbortSignal | undefined,
): Promise<Response> {
	try {
		const response = await fetch(url, { ...init, signal: deadline(signal) });
		if (!response.ok) throw await errorFrom(response);
		return response;
	} catch (error) {
		// Undici surfaces transport failures as a bare "fetch failed"; the cause
		// (ECONNRESET/ENETUNREACH/EAI_AGAIN) is what a retry decision needs.
		if (error instanceof MistralOcrError) throw error;
		if (signal?.aborted) throw abortError();
		const cause = (error as { cause?: { code?: string; message?: string } }).cause;
		const detail = cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error));
		throw new MistralOcrError("transient", `Mistral OCR network failure: ${detail}`);
	}
}

async function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	throwIfAborted(signal);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => { clearTimeout(timer); reject(abortError()); };
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Test seam for retry pacing: unit tests run with zero delays. */
export const mistralOcrTiming = { retryDelaysMs: [1_000, 3_000] as readonly number[] };

/** Retries the transient class only — a rate limit must not multiply requests
 *  the way splitting would, and a rejected key never becomes valid by retry. */
async function withRetry<T>(run: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await run();
		} catch (error) {
			const retryable = error instanceof MistralOcrError && error.kind === "transient";
			if (!retryable || attempt >= MAX_ATTEMPTS - 1) throw error;
			const delays = mistralOcrTiming.retryDelaysMs;
			await sleep(delays[attempt] ?? delays.at(-1) ?? 0, signal);
		}
	}
}

type OcrDocument = { type: "document_url"; document_url: string } | { file_id: string };

async function requestOcr(
	document: OcrDocument,
	pages: number[] | undefined,
	model: string,
	signal: AbortSignal | undefined,
): Promise<{ pages: OcrPageText[]; pagesProcessed: number; model: string }> {
	const body: Record<string, unknown> = {
		model,
		document,
		// Text is the deliverable: image payloads would only bloat the response.
		include_image_base64: false,
		include_blocks: false,
		table_format: "markdown",
	};
	// The API's page selection is 0-based; ours is 1-based.
	if (pages?.length) body.pages = pages.map((page) => page - 1);
	const response = await fetchBody(`${MISTRAL_OCR_BASE_URL}/v1/ocr`, {
		method: "POST",
		headers: { authorization: `Bearer ${apiKey()}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	}, signal);
	const parsed: unknown = await response.json().catch(() => {
		throw new MistralOcrError("transient", "Mistral OCR returned an unreadable response.");
	});
	const rows = (parsed as { pages?: unknown })?.pages;
	if (!Array.isArray(rows)) throw new MistralOcrError("transient", "Mistral OCR returned no pages.");
	const out: OcrPageText[] = [];
	for (const row of rows) {
		const index = (row as { index?: unknown })?.index;
		const markdown = (row as { markdown?: unknown })?.markdown;
		if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
			throw new MistralOcrError("transient", "Mistral OCR returned an invalid page index.");
		}
		if (typeof markdown !== "string") {
			throw new MistralOcrError("transient", "Mistral OCR returned a non-text page.");
		}
		out.push({ number: index + 1, markdown });
	}
	const usage = (parsed as { usage_info?: { pages_processed?: unknown } })?.usage_info;
	const pagesProcessed = typeof usage?.pages_processed === "number" ? usage.pages_processed : out.length;
	const modelName = (parsed as { model?: unknown })?.model;
	return { pages: out, pagesProcessed, model: typeof modelName === "string" && modelName ? modelName : model };
}

/** The annotation format a standalone image needs: bbox_annotation_format is
 *  for page regions and yields nothing here. */
const IMAGE_ANNOTATION_FORMAT = {
	type: "json_schema",
	json_schema: {
		name: "image_annotation",
		schema: {
			type: "object",
			properties: {
				image_type: { type: "string" },
				short_description: { type: "string" },
			},
			required: ["image_type", "short_description"],
		},
	},
};

const MARKDOWN_IMAGE_REFERENCE = /!\[[^\]]*\](\([^()]*(?:\([^()]*\)[^()]*)*\)|\[[^\]]*\])/g;

/** Drawings come back as nothing but image references; the text is the deliverable. */
function stripImageReferences(markdown: string): string {
	return markdown.replace(MARKDOWN_IMAGE_REFERENCE, "");
}

/** The annotation's two fields as one short text — absent, unparsable or
 *  fieldless annotations have no description. */
function imageDescription(annotation: unknown): string | null {
	let value = annotation;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value) as unknown;
		} catch {
			return null;
		}
	}
	if (typeof value !== "object" || value === null) return null;
	const fields = value as { image_type?: unknown; short_description?: unknown };
	const imageType = typeof fields.image_type === "string" ? fields.image_type : null;
	const shortDescription = typeof fields.short_description === "string" ? fields.short_description : null;
	if (imageType !== null && shortDescription !== null) return `${imageType}: ${shortDescription}`;
	return imageType ?? shortDescription;
}

type OcrImageDocument = { type: "image_url"; image_url: string } | { file_id: string };

/** One image in, its text and description out — no page selection, so no bisection. */
async function requestImageOcr(
	document: OcrImageDocument,
	model: string,
	signal: AbortSignal | undefined,
): Promise<OcrImageText> {
	const response = await fetchBody(`${MISTRAL_OCR_BASE_URL}/v1/ocr`, {
		method: "POST",
		headers: { authorization: `Bearer ${apiKey()}`, "content-type": "application/json" },
		body: JSON.stringify({
			model,
			document,
			document_annotation_format: IMAGE_ANNOTATION_FORMAT,
			include_image_base64: false,
		}),
	}, signal);
	const parsed: unknown = await response.json().catch(() => {
		throw new MistralOcrError("transient", "Mistral OCR returned an unreadable response.");
	});
	const rows = (parsed as { pages?: unknown })?.pages;
	if (!Array.isArray(rows)) throw new MistralOcrError("transient", "Mistral OCR returned no pages.");
	const markdown: string[] = [];
	for (const row of rows) {
		const page = (row as { markdown?: unknown })?.markdown;
		if (typeof page !== "string") {
			throw new MistralOcrError("transient", "Mistral OCR returned a non-text page.");
		}
		markdown.push(stripImageReferences(page));
	}
	const modelName = (parsed as { model?: unknown })?.model;
	return {
		ocrText: markdown.join("\n").trim(),
		description: imageDescription((parsed as { document_annotation?: unknown })?.document_annotation),
		model: typeof modelName === "string" && modelName ? modelName : model,
	};
}

/** Upload once, then OCR by file_id — the path for documents whose base64
 *  body would exceed the request cap. */
async function uploadForOcr(
	data: Uint8Array,
	fileName: string,
	mimeType: string,
	signal: AbortSignal | undefined,
): Promise<string> {
	const form = new FormData();
	form.append("purpose", "ocr");
	// Copy into a fresh ArrayBuffer-backed view: BlobPart refuses a
	// Uint8Array<ArrayBufferLike> (the bytes may live on a shared buffer).
	form.append("file", new File([new Uint8Array(data)], fileName, { type: mimeType }));
	const response = await fetchBody(`${MISTRAL_OCR_BASE_URL}/v1/files`, {
		method: "POST",
		headers: { authorization: `Bearer ${apiKey()}` },
		body: form,
	}, signal);
	const parsed: unknown = await response.json().catch(() => {
		throw new MistralOcrError("transient", "Mistral Files returned an unreadable response.");
	});
	const id = (parsed as { id?: unknown })?.id;
	if (typeof id !== "string" || !id) throw new MistralOcrError("transient", "Mistral Files returned no file id.");
	return id;
}

function halfOf(pages: number[]): [number[], number[]] {
	const middle = Math.ceil(pages.length / 2);
	return [pages.slice(0, middle), pages.slice(middle)];
}

function allPages(pageCount: number): number[] {
	return Array.from({ length: pageCount }, (_, index) => index + 1);
}

/** The base64 data URL — built once per document, never per bisected half. */
function pdfDataUrl(data: Uint8Array): string {
	return `data:application/pdf;base64,${Buffer.from(data).toString("base64")}`;
}

function imageDataUrl(data: Uint8Array, mimeType: "image/png" | "image/jpeg"): string {
	return `data:${mimeType};base64,${Buffer.from(data).toString("base64")}`;
}

interface RunState {
	model: string;
	fileId?: string;
	dataUrl?: string;
}

/** The OCR runner: whole document first, bisecting the page selection only
 *  when a request cannot succeed as sent (owner-approved policy). */
export function createMistralOcrClient(): MistralOcrClient {
	async function run(data: Uint8Array, options: OcrRequestOptions, state: RunState): Promise<OcrPageText[]> {
		const { signal, pageCount } = options;
		// An absent selection means "every page": materialize it so a failure
		// can bisect, when the caller told us how many pages there are.
		const selection = options.pages ?? (pageCount ? allPages(pageCount) : undefined);
		throwIfAborted(signal);

		const document: OcrDocument = state.fileId
			? { file_id: state.fileId }
			: base64Size(data.byteLength) + 512 > MAX_OCR_REQUEST_BYTES
				? { file_id: (state.fileId = await withRetry(() => uploadForOcr(data, "document.pdf", "application/pdf", signal), signal)) }
				: { type: "document_url", document_url: (state.dataUrl ??= pdfDataUrl(data)) };

		try {
			return (await withRetry(() => requestOcr(document, selection, state.model, signal), signal)).pages;
		} catch (error) {
			if (!(error instanceof MistralOcrError) || signal?.aborted) throw error;
			if (error.kind === "auth" || error.kind === "invalid") throw error;
			// Too large on a data URL: the DOCUMENT, not the page selection, is
			// what the cap measures — move it to the Files API and keep the same
			// selection (no split can help while the bytes ride the request).
			if (error.kind === "too-large" && "type" in document) {
				const file_id = state.fileId = await withRetry(() => uploadForOcr(data, "document.pdf", "application/pdf", signal), signal);
				return (await withRetry(() => requestOcr({ file_id }, selection, state.model, signal), signal)).pages;
			}
			// A single page (or an unknown page count) cannot be split further:
			// the caller decides between pdfjs fallback and a failure.
			if (!selection || selection.length <= 1) throw error;
			const [first, second] = halfOf(selection);
			const head = await run(data, { ...options, pages: first }, state);
			const tail = await run(data, { ...options, pages: second }, state);
			return [...head, ...tail];
		}
	}

	return {
		async ocrPdf(data, options = {}) {
			const model = mistralOcrModel();
			const pages = await run(data, options, { model });
			const unique = new Map(pages.map((page) => [page.number, page]));
			const sorted = [...unique.values()].sort((a, b) => a.number - b.number);
			return { model, pages: sorted, pagesProcessed: sorted.length };
		},

		async ocrImage(data, mimeType, options = {}) {
			const model = mistralOcrModel();
			const { signal } = options;
			throwIfAborted(signal);
			const fileName = mimeType === "image/png" ? "image.png" : "image.jpeg";
			const document: OcrImageDocument = base64Size(data.byteLength) + 512 > MAX_OCR_REQUEST_BYTES
				? { file_id: await withRetry(() => uploadForOcr(data, fileName, mimeType, signal), signal) }
				: { type: "image_url", image_url: imageDataUrl(data, mimeType) };
			try {
				return await withRetry(() => requestImageOcr(document, model, signal), signal);
			} catch (error) {
				if (!(error instanceof MistralOcrError) || signal?.aborted) throw error;
				// Too large on a data URL: the bytes are the problem, so the image
				// rides the Files API and the retry names the file id.
				if (error.kind !== "too-large" || !("type" in document)) throw error;
				const file_id = await withRetry(() => uploadForOcr(data, fileName, mimeType, signal), signal);
				return await withRetry(() => requestImageOcr({ file_id }, model, signal), signal);
			}
		},
	};
}

const defaultClient = createMistralOcrClient();

/** The live client, unless a test injected one. */
export function getMistralOcr(): MistralOcrClient {
	return { ...defaultClient, ...mistralOcrOverride.current };
}
