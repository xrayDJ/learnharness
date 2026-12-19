/**
 * mistral-ocr — the /v1/ocr client behind the pdf-reader and the notes
 * import. The network is the seam here: every case drives a fake fetch and
 * asserts the wire shape, the failure policy (retry/split/fallback classes)
 * and the page-index mapping (API 0-based → our 1-based).
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	MISTRAL_OCR_BASE_URL,
	MAX_OCR_REQUEST_BYTES,
	MistralOcrError,
	createMistralOcrClient,
	mistralOcrEnabled,
	mistralOcrModel,
	mistralOcrTiming,
} from "../src/agent/subagents/mistral-ocr.ts";

const realFetch = globalThis.fetch;
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);

type Call = { url: string; init: RequestInit };
const bodyOf = (call: Call) => JSON.parse(String(call.init.body)) as Record<string, unknown>;

function installFetch(handler: (call: Call) => Response | Promise<Response>): Call[] {
	const calls: Call[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const call = { url: String(input), init };
		calls.push(call);
		return handler(call);
	}) as typeof fetch;
	return calls;
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ocrResponse = (pages: { index: number; markdown: string }[], model = "mistral-ocr-latest") =>
	json({ model, pages, usage_info: { pages_processed: pages.length, doc_size_bytes: PDF.byteLength } });

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

const imageResponse = (pages: { index: number; markdown: string }[], annotation?: unknown) =>
	json({ model: "mistral-ocr-latest", pages, document_annotation: annotation, usage_info: { pages_processed: pages.length } });

describe("mistral-ocr — the OCR client", () => {
	const saved = {
		key: process.env.MISTRAL_API_KEY,
		disable: process.env.LH_MISTRAL_OCR,
		model: process.env.LH_MISTRAL_OCR_MODEL,
	};
	const savedDelays = mistralOcrTiming.retryDelaysMs;

	beforeEach(() => {
		process.env.MISTRAL_API_KEY = "test-key";
		delete process.env.LH_MISTRAL_OCR;
		delete process.env.LH_MISTRAL_OCR_MODEL;
		// Retry pacing is irrelevant to the assertions; never sleep in tests.
		mistralOcrTiming.retryDelaysMs = [0, 0];
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
		mistralOcrTiming.retryDelaysMs = savedDelays;
		for (const [name, value] of [["MISTRAL_API_KEY", saved.key], ["LH_MISTRAL_OCR", saved.disable], ["LH_MISTRAL_OCR_MODEL", saved.model]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	it("sends the documented request and maps 0-based indexes to 1-based pages", async () => {
		const calls = installFetch(() =>
			ocrResponse([
				{ index: 0, markdown: "# Slide one" },
				{ index: 2, markdown: "| a | b |" },
			]),
		);
		const result = await createMistralOcrClient().ocrPdf(PDF);
		assert.equal(calls.length, 1);
		const [call] = calls;
		assert.equal(call!.url, `${MISTRAL_OCR_BASE_URL}/v1/ocr`);
		assert.equal(call!.init.method, "POST");
		const headers = call!.init.headers as Record<string, string>;
		assert.equal(headers.authorization, "Bearer test-key");
		const body = bodyOf(call!);
		assert.equal(body.model, "mistral-ocr-latest");
		const document = body.document as { type: string; document_url: string };
		assert.equal(document.type, "document_url");
		assert.match(document.document_url, /^data:application\/pdf;base64,/);
		assert.equal(body.include_image_base64, false);
		assert.equal(body.include_blocks, false);
		assert.equal(body.table_format, "markdown");
		assert.equal(body.pages, undefined, "an absent selection sends no page filter");
		assert.deepEqual(result.pages, [
			{ number: 1, markdown: "# Slide one" },
			{ number: 3, markdown: "| a | b |" },
		]);
		assert.equal(result.pagesProcessed, 2);
		assert.equal(result.model, "mistral-ocr-latest");
	});

	it("sends a 1-based page selection as the API's 0-based list", async () => {
		const calls = installFetch(() => ocrResponse([{ index: 1, markdown: "two" }]));
		await createMistralOcrClient().ocrPdf(PDF, { pages: [2, 4], pageCount: 4 });
		assert.deepEqual(bodyOf(calls[0]!).pages, [1, 3]);
	});

	it("is off without a key and with LH_MISTRAL_OCR=0", () => {
		assert.equal(mistralOcrEnabled(), true);
		process.env.LH_MISTRAL_OCR = "0";
		assert.equal(mistralOcrEnabled(), false);
		delete process.env.LH_MISTRAL_OCR;
		delete process.env.MISTRAL_API_KEY;
		assert.equal(mistralOcrEnabled(), false);
	});

	it("honors LH_MISTRAL_OCR_MODEL and defaults to mistral-ocr-latest", async () => {
		const calls = installFetch(() => ocrResponse([{ index: 0, markdown: "x" }], "mistral-ocr-4"));
		assert.equal(mistralOcrModel(), "mistral-ocr-latest");
		process.env.LH_MISTRAL_OCR_MODEL = "mistral-ocr-4";
		const result = await createMistralOcrClient().ocrPdf(PDF);
		assert.equal(bodyOf(calls[0]!).model, "mistral-ocr-4");
		assert.equal(result.model, "mistral-ocr-4");
	});

	it("retries a transient failure, then succeeds", async () => {
		let attempt = 0;
		const calls = installFetch(() => (++attempt === 1 ? json({ message: "boom" }, 500) : ocrResponse([{ index: 0, markdown: "ok" }])));
		const result = await createMistralOcrClient().ocrPdf(PDF);
		assert.equal(calls.length, 2);
		assert.equal(result.pages[0]!.markdown, "ok");
	});

	it("never retries a rejected key", async () => {
		const calls = installFetch(() => json({ message: "unauthorized" }, 401));
		await assert.rejects(() => createMistralOcrClient().ocrPdf(PDF), (error: unknown) =>
			error instanceof MistralOcrError && error.kind === "auth" && error.status === 401);
		assert.equal(calls.length, 1);
	});

	it("never retries a rejected request", async () => {
		const calls = installFetch(() => json({ message: "bad document" }, 400));
		await assert.rejects(() => createMistralOcrClient().ocrPdf(PDF), (error: unknown) =>
			error instanceof MistralOcrError && error.kind === "invalid");
		assert.equal(calls.length, 1);
	});

	it("moves a 413 data URL to the Files API and retries by file_id", async () => {
		const calls = installFetch((call) => {
			if (call.url.endsWith("/v1/files")) return json({ id: "file-abc", purpose: "ocr" });
			const body = bodyOf(call);
			const document = body.document as { file_id?: string; type?: string };
			if (document.file_id === "file-abc") return ocrResponse([{ index: 0, markdown: "from file" }]);
			return json({ message: "payload too large" }, 413);
		});
		const result = await createMistralOcrClient().ocrPdf(PDF, { pageCount: 1 });
		assert.equal(calls.length, 3);
		assert.equal(calls[1]!.url, `${MISTRAL_OCR_BASE_URL}/v1/files`);
		const form = calls[1]!.init.body as FormData;
		assert.equal(form.get("purpose"), "ocr");
		assert.ok(form.get("file") instanceof File);
		assert.deepEqual(bodyOf(calls[2]!).document, { file_id: "file-abc" });
		assert.equal(result.pages[0]!.markdown, "from file");
	});

	it("uploads above the encoded-body cap instead of building a data URL", async () => {
		// base64 inflates 4/3: this crosses MAX_OCR_REQUEST_BYTES once encoded.
		const big = new Uint8Array(Math.ceil((MAX_OCR_REQUEST_BYTES * 3) / 4) + 1_024);
		const calls = installFetch((call) =>
			call.url.endsWith("/v1/files") ? json({ id: "file-big" }) : ocrResponse([{ index: 0, markdown: "big" }]));
		const result = await createMistralOcrClient().ocrPdf(big);
		assert.equal(calls[0]!.url, `${MISTRAL_OCR_BASE_URL}/v1/files`);
		assert.equal(calls[1]!.url, `${MISTRAL_OCR_BASE_URL}/v1/ocr`);
		assert.deepEqual(bodyOf(calls[1]!).document, { file_id: "file-big" });
		assert.equal(result.pages[0]!.markdown, "big");
	});

	it("bisects a multi-page selection once the transient retries are exhausted", async () => {
		const calls = installFetch((call) => {
			const pages = bodyOf(call).pages as number[] | undefined;
			if (pages?.length === 4) return json({ message: "upstream" }, 503);
			const indexes = pages ?? [];
			return ocrResponse(indexes.map((index) => ({ index, markdown: `page ${index + 1}` })));
		});
		const result = await createMistralOcrClient().ocrPdf(PDF, { pageCount: 4 });
		// 3 attempts on the whole selection, then one request per half.
		assert.equal(calls.length, 5);
		assert.deepEqual(result.pages.map((page) => page.number), [1, 2, 3, 4]);
		assert.deepEqual(result.pages.map((page) => page.markdown), ["page 1", "page 2", "page 3", "page 4"]);
	});

	it("gives up on a single page that keeps failing", async () => {
		const calls = installFetch(() => json({ message: "upstream" }, 500));
		await assert.rejects(() => createMistralOcrClient().ocrPdf(PDF, { pages: [3], pageCount: 9 }), (error: unknown) =>
			error instanceof MistralOcrError && error.kind === "transient");
		assert.equal(calls.length, 3, "one page cannot be split further");
	});

	it("rejects an unreadable response (after the retry budget)", async () => {
		const calls = installFetch(() => json({ model: "mistral-ocr-latest" }));
		await assert.rejects(() => createMistralOcrClient().ocrPdf(PDF), /returned no pages/);
		assert.equal(calls.length, 3);
	});

	it("stops on an aborted signal before any request", async () => {
		const calls = installFetch(() => ocrResponse([{ index: 0, markdown: "never" }]));
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(() => createMistralOcrClient().ocrPdf(PDF, { signal: controller.signal }), (error: unknown) =>
			error instanceof Error && error.name === "AbortError");
		assert.equal(calls.length, 0);
	});

	it("sends the documented image request and reads the page text", async () => {
		const calls = installFetch(() => imageResponse([{ index: 0, markdown: "Sign: exit" }]));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(calls.length, 1);
		const [call] = calls;
		assert.equal(call!.url, `${MISTRAL_OCR_BASE_URL}/v1/ocr`);
		assert.equal(call!.init.method, "POST");
		const headers = call!.init.headers as Record<string, string>;
		assert.equal(headers.authorization, "Bearer test-key");
		const body = bodyOf(call!);
		assert.equal(body.model, "mistral-ocr-latest");
		assert.deepEqual(body.document, {
			type: "image_url",
			image_url: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`,
		});
		const format = body.document_annotation_format as {
			type: string;
			json_schema: { name: string; schema: { type: string; properties: Record<string, unknown>; required: string[] } };
		};
		assert.equal(format.type, "json_schema");
		assert.equal(format.json_schema.name, "image_annotation");
		assert.equal(format.json_schema.schema.type, "object");
		assert.deepEqual(Object.keys(format.json_schema.schema.properties), ["image_type", "short_description"]);
		assert.deepEqual(format.json_schema.schema.required, ["image_type", "short_description"]);
		assert.equal(body.include_image_base64, false);
		assert.equal(result.ocrText, "Sign: exit");
		assert.equal(result.description, null);
		assert.equal(result.model, "mistral-ocr-latest");
	});

	it("sends the jpeg data URL for image/jpeg", async () => {
		const calls = installFetch(() => imageResponse([{ index: 0, markdown: "photo" }]));
		await createMistralOcrClient().ocrImage(JPEG, "image/jpeg");
		assert.deepEqual(bodyOf(calls[0]!).document, {
			type: "image_url",
			image_url: `data:image/jpeg;base64,${Buffer.from(JPEG).toString("base64")}`,
		});
	});

	it("reads a JSON-string document_annotation as one description", async () => {
		installFetch(() => imageResponse(
			[{ index: 0, markdown: "Slide text" }],
			JSON.stringify({ image_type: "text", short_description: "A text snippet from a lecture slide" }),
		));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.description, "text: A text snippet from a lecture slide");
	});

	it("accepts the annotation already as an object", async () => {
		installFetch(() => imageResponse(
			[{ index: 0, markdown: "Slide text" }],
			{ image_type: "drawing", short_description: "A hand-drawn circuit" },
		));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.description, "drawing: A hand-drawn circuit");
	});

	it("uses the one annotation field that is a string", async () => {
		installFetch(() => imageResponse([{ index: 0, markdown: "Slide text" }], { short_description: "Only a description" }));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.description, "Only a description");
	});

	it("reports no description without an annotation", async () => {
		installFetch(() => imageResponse([{ index: 0, markdown: "Slide text" }]));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.description, null);
	});

	it("reports no description when the annotation is not JSON", async () => {
		installFetch(() => imageResponse([{ index: 0, markdown: "Slide text" }], "not json"));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.description, null);
	});

	it("keeps the page text and drops every image reference", async () => {
		installFetch(() => imageResponse([
			{ index: 0, markdown: "![img-0.jpeg](img-0.jpeg)\nSign: exit" },
			{ index: 1, markdown: "Second page ![img-1.jpeg](img-1.jpeg)" },
		]));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.ocrText, "Sign: exit\nSecond page");
	});

	it("drops an inline image reference whose destination has parentheses", async () => {
		installFetch(() => imageResponse([{ index: 0, markdown: "![x](foo(1).png)\nSign: exit" }]));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.ocrText, "Sign: exit");
	});

	it("drops reference-style image references", async () => {
		installFetch(() => imageResponse([{ index: 0, markdown: "![chart][ref]\n![chart][]\nSign: exit" }]));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.ocrText, "Sign: exit");
	});

	it("gives an empty text when the page is only image references", async () => {
		installFetch(() => imageResponse([{ index: 0, markdown: "![img-0.jpeg](img-0.jpeg)" }]));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(result.ocrText, "");
	});

	it("never retries a rejected key on an image", async () => {
		const calls = installFetch(() => json({ message: "unauthorized" }, 401));
		await assert.rejects(() => createMistralOcrClient().ocrImage(PNG, "image/png"), (error: unknown) =>
			error instanceof MistralOcrError && error.kind === "auth" && error.status === 401);
		assert.equal(calls.length, 1);
	});

	it("retries a transient image failure, then succeeds", async () => {
		let attempt = 0;
		const calls = installFetch(() => (++attempt === 1 ? json({ message: "boom" }, 500) : imageResponse([{ index: 0, markdown: "ok" }])));
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(calls.length, 2);
		assert.equal(result.ocrText, "ok");
	});

	it("moves a 413 image data URL to the Files API and retries by file_id", async () => {
		const calls = installFetch((call) => {
			if (call.url.endsWith("/v1/files")) return json({ id: "file-img", purpose: "ocr" });
			const document = bodyOf(call).document as { file_id?: string };
			if (document.file_id === "file-img") return imageResponse([{ index: 0, markdown: "from file" }]);
			return json({ message: "payload too large" }, 413);
		});
		const result = await createMistralOcrClient().ocrImage(PNG, "image/png");
		assert.equal(calls.length, 3);
		assert.equal(calls[1]!.url, `${MISTRAL_OCR_BASE_URL}/v1/files`);
		const form = calls[1]!.init.body as FormData;
		assert.equal(form.get("purpose"), "ocr");
		const file = form.get("file");
		assert.ok(file instanceof File);
		assert.equal(file.name, "image.png");
		assert.equal(file.type, "image/png");
		assert.deepEqual(bodyOf(calls[2]!).document, { file_id: "file-img" });
		assert.equal(result.ocrText, "from file");
	});

	it("uploads an oversized image instead of building a data URL", async () => {
		// base64 inflates 4/3: this crosses MAX_OCR_REQUEST_BYTES once encoded.
		const big = new Uint8Array(Math.ceil((MAX_OCR_REQUEST_BYTES * 3) / 4) + 1_024);
		const calls = installFetch((call) =>
			call.url.endsWith("/v1/files") ? json({ id: "file-big-image" }) : imageResponse([{ index: 0, markdown: "big" }]));
		const result = await createMistralOcrClient().ocrImage(big, "image/jpeg");
		assert.equal(calls[0]!.url, `${MISTRAL_OCR_BASE_URL}/v1/files`);
		const file = (calls[0]!.init.body as FormData).get("file");
		assert.ok(file instanceof File);
		assert.equal(file.name, "image.jpeg");
		assert.equal(file.type, "image/jpeg");
		assert.deepEqual(bodyOf(calls[1]!).document, { file_id: "file-big-image" });
		assert.equal(result.ocrText, "big");
	});

	it("rejects an unreadable image response (after the retry budget)", async () => {
		const calls = installFetch(() => json({ model: "mistral-ocr-latest" }));
		await assert.rejects(() => createMistralOcrClient().ocrImage(PNG, "image/png"), /returned no pages/);
		assert.equal(calls.length, 3);
	});

	it("rejects an image page whose markdown is not text", async () => {
		installFetch(() => json({ pages: [{ index: 0, markdown: 3 }] }));
		await assert.rejects(() => createMistralOcrClient().ocrImage(PNG, "image/png"), /non-text page/);
	});

	it("stops an image call on an aborted signal before any request", async () => {
		const calls = installFetch(() => imageResponse([{ index: 0, markdown: "never" }]));
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(() => createMistralOcrClient().ocrImage(PNG, "image/png", { signal: controller.signal }), (error: unknown) =>
			error instanceof Error && error.name === "AbortError");
		assert.equal(calls.length, 0);
	});
});
