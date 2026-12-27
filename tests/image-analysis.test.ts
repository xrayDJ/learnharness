/**
 * Turn-start image analysis (src/server/image-analysis.ts): each conversation
 * image is analyzed exactly once, in the background, and stored keyed by the
 * SHA-256 of its decoded bytes — the identity the Mistral Vibe transcript
 * names images by.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ChatRecord, ImageAnnotation } from "../src/core/contracts/chat.ts";
import { learnerImageId } from "../src/agent/mistral-vibe/transcript.ts";
import { createImageAnalysis, type ImageAnalysisDeps } from "../src/server/image-analysis.ts";

const NOW = "2026-12-19T12:00:00.000Z";
const CHAT_ID = "chat_image_analysis";

const PNG_BYTES = Buffer.from("learner sketch: a parabola over its axes");
const JPEG_BYTES = Buffer.from("photograph: a triangle drawn on paper");
const PNG: ImageContent = { type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/png" };
const JPEG: ImageContent = { type: "image", data: JPEG_BYTES.toString("base64"), mimeType: "image/jpeg" };
const OTHER: ImageContent = {
	type: "image",
	data: Buffer.from("a picture of a circle").toString("base64"),
	mimeType: "image/png",
};

/** The identity, computed from the bytes the learner sent (not from the base64). */
function imageIdOf(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
const PNG_ID = imageIdOf(PNG_BYTES);
const JPEG_ID = imageIdOf(JPEG_BYTES);

type OcrResult = { ocrText: string; description: string | null; model: string };
type OcrCall = {
	data: Uint8Array;
	mimeType: "image/png" | "image/jpeg";
	options: { signal?: AbortSignal } | undefined;
	resolve(result: OcrResult): void;
	reject(error: unknown): void;
};
type Save = { chatId: string; imageId: string; annotation: ImageAnnotation };

function userMessage(content: string | (TextContent | ImageContent)[]): AgentMessage {
	return { role: "user", content, timestamp: 0 };
}

function toolResultMessage(content: (TextContent | ImageContent)[]): AgentMessage {
	return { role: "toolResult", toolCallId: "call_image", toolName: "snap", content, isError: false, timestamp: 0 };
}

function settle(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function harness() {
	const record: ChatRecord = { id: CHAT_ID, title: "Images", createdAt: NOW, updatedAt: NOW, messages: [] };
	const records = new Map<string, ChatRecord>([[CHAT_ID, record]]);
	const ocrCalls: OcrCall[] = [];
	const saves: Save[] = [];
	const announced: string[] = [];
	const logs: string[] = [];
	let permitted = true;
	let allowedChecks = 0;
	const deps: ImageAnalysisDeps = {
		chatStore: {
			getChat: (id) => records.get(id),
			saveImageAnnotation: (id, imageId, annotation) => {
				const target = records.get(id);
				if (!target) throw new Error(`Chat not found: ${id}`);
				target.imageAnnotations = { ...target.imageAnnotations, [imageId]: annotation };
				saves.push({ chatId: id, imageId, annotation });
			},
		},
		ocr: {
			ocrImage: (data, mimeType, options) => new Promise<OcrResult>((resolve, reject) => {
				ocrCalls.push({ data, mimeType, options, resolve, reject });
			}),
		},
		allowed: () => {
			allowedChecks++;
			return permitted;
		},
		announce: (chatId) => {
			announced.push(chatId);
		},
		now: () => NOW,
		log: (message) => {
			logs.push(message);
		},
	};
	return {
		analysis: createImageAnalysis(deps),
		record,
		ocrCalls,
		saves,
		announced,
		logs,
		disallow: () => { permitted = false; },
		allowedChecks: () => allowedChecks,
	};
}

describe("turn-start image analysis", () => {
	it("analyzes each unannotated image exactly once, even across rapid starts", async () => {
		const h = harness();
		const messages = [userMessage([{ type: "text", text: "Two pictures." }, PNG, JPEG])];
		h.analysis.startForChat(CHAT_ID, messages);
		h.analysis.startForChat(CHAT_ID, messages);
		assert.equal(h.ocrCalls.length, 2);
		h.ocrCalls[0]!.resolve({ ocrText: "a parabola over its axes", description: "A sketched parabola", model: "mistral-ocr-latest" });
		h.ocrCalls[1]!.resolve({ ocrText: "a triangle", description: null, model: "mistral-ocr-latest" });
		await settle();
		assert.deepEqual(h.record.imageAnnotations, {
			[PNG_ID]: { ocrText: "a parabola over its axes", description: "A sketched parabola", model: "mistral-ocr-latest", annotatedAt: NOW },
			[JPEG_ID]: { ocrText: "a triangle", description: null, model: "mistral-ocr-latest", annotatedAt: NOW },
		});
		assert.deepEqual(h.saves.map((save) => save.chatId), [CHAT_ID, CHAT_ID]);
		assert.deepEqual(h.announced, [CHAT_ID, CHAT_ID]);
		assert.deepEqual(h.logs, []);
		h.analysis.startForChat(CHAT_ID, messages);
		await settle();
		assert.equal(h.ocrCalls.length, 2, "a later turn requests nothing new");
		assert.equal(h.saves.length, 2);
	});

	it("never re-requests an image that holds a success or a failure entry", async () => {
		const h = harness();
		h.record.imageAnnotations = {
			[PNG_ID]: { ocrText: "already read", description: null, model: "mistral-ocr-latest", annotatedAt: NOW },
			[JPEG_ID]: { error: "provider timeout", failedAt: NOW },
		};
		h.analysis.startForChat(CHAT_ID, [userMessage([PNG, JPEG])]);
		await settle();
		assert.equal(h.ocrCalls.length, 0);
		assert.equal(h.saves.length, 0);
		assert.deepEqual(h.announced, []);
	});

	it("stores a failed analysis and never retries it", async () => {
		const h = harness();
		const messages = [userMessage([PNG, JPEG])];
		h.analysis.startForChat(CHAT_ID, messages);
		assert.equal(h.ocrCalls.length, 2);
		h.ocrCalls[0]!.reject(new Error("Mistral OCR request failed (500)"));
		h.ocrCalls[1]!.reject("offline");
		await settle();
		assert.deepEqual(h.record.imageAnnotations, {
			[PNG_ID]: { error: "Mistral OCR request failed (500)", failedAt: NOW },
			[JPEG_ID]: { error: "offline", failedAt: NOW },
		});
		assert.deepEqual(h.announced, [CHAT_ID, CHAT_ID]);
		assert.deepEqual(h.logs, []);
		h.analysis.startForChat(CHAT_ID, messages);
		await settle();
		assert.equal(h.ocrCalls.length, 2);
		assert.equal(h.saves.length, 2);
	});

	it("requests and stores nothing while the provider is disallowed", async () => {
		const h = harness();
		h.disallow();
		h.analysis.startForChat(CHAT_ID, [userMessage([PNG])]);
		await settle();
		assert.equal(h.allowedChecks(), 1);
		assert.equal(h.ocrCalls.length, 0);
		assert.equal(h.saves.length, 0);
		assert.equal(h.record.imageAnnotations, undefined);
	});

	it("finds images inside tool results and sends the decoded bytes with their mime type", async () => {
		const h = harness();
		h.analysis.startForChat(CHAT_ID, [toolResultMessage([PNG, JPEG, PNG])]);
		assert.equal(h.ocrCalls.length, 2, "a repeated image is one candidate");
		assert.deepEqual(h.ocrCalls.map((call) => call.mimeType), ["image/png", "image/jpeg"]);
		assert.deepEqual(h.ocrCalls.map((call) => Buffer.from(call.data).toString("base64")), [PNG.data, JPEG.data]);
	});

	it("ignores an unknown chat", async () => {
		const h = harness();
		assert.doesNotThrow(() => h.analysis.startForChat("chat_unknown_session", [userMessage([PNG])]));
		await settle();
		assert.equal(h.allowedChecks(), 1);
		assert.equal(h.ocrCalls.length, 0);
		assert.equal(h.saves.length, 0);
		assert.deepEqual(h.logs, []);
	});

	it("keys each analysis by the SHA-256 of the decoded bytes, whose head is the transcript's image id", async () => {
		const h = harness();
		h.analysis.startForChat(CHAT_ID, [userMessage([PNG, JPEG])]);
		h.ocrCalls[0]!.resolve({ ocrText: "text", description: null, model: "mistral-ocr-latest" });
		h.ocrCalls[1]!.resolve({ ocrText: "text", description: null, model: "mistral-ocr-latest" });
		await settle();
		for (const [image, bytes] of [[PNG, PNG_BYTES], [JPEG, JPEG_BYTES]] as const) {
			const imageId = imageIdOf(bytes);
			assert.ok(h.record.imageAnnotations![imageId], `the entry is keyed by the full hash of the ${image.mimeType}`);
			assert.equal(imageId.slice(0, 16), learnerImageId(image.data));
		}
		assert.equal(h.saves.map((save) => save.imageId).length, 2);
	});

	it("logs a store failure instead of throwing it", async () => {
		const h = harness();
		const failing = createImageAnalysis({
			chatStore: {
				getChat: () => h.record,
				saveImageAnnotation: () => { throw new Error("disk full"); },
			},
			ocr: { ocrImage: () => Promise.resolve({ ocrText: "text", description: null, model: "mistral-ocr-latest" }) },
			allowed: () => true,
			announce: () => assert.fail("an unsaved annotation is never announced"),
			now: () => NOW,
			log: (message) => { h.logs.push(message); },
		});
		assert.doesNotThrow(() => failing.startForChat(CHAT_ID, [userMessage([OTHER])]));
		await settle();
		assert.equal(h.logs.length, 1);
		assert.match(h.logs[0]!, /disk full/);
	});
});

describe("turn-start image analysis under a session authority", () => {
	it("hands the session signal to OCR and stores nothing once the authority has lapsed", async () => {
		const h = harness();
		const controller = new AbortController();
		let current = true;
		h.analysis.startForChat(CHAT_ID, [userMessage([PNG, JPEG])], { current: () => current, signal: controller.signal });
		assert.equal(h.ocrCalls.length, 2);
		assert.equal(h.ocrCalls[0]!.options?.signal, controller.signal, "OCR runs under the session signal");
		current = false;
		h.ocrCalls[0]!.resolve({ ocrText: "a parabola over its axes", description: null, model: "mistral-ocr-latest" });
		await settle();
		assert.equal(h.saves.length, 0, "a replaced binding owns no late save");
		current = true;
		controller.abort();
		h.ocrCalls[1]!.reject(new DOMException("Request was aborted", "AbortError"));
		await settle();
		assert.equal(h.saves.length, 0, "an aborted session stores no failure entry");
		assert.equal(h.record.imageAnnotations, undefined);
		assert.deepEqual(h.announced, []);
		assert.deepEqual(h.logs, []);
	});
});
