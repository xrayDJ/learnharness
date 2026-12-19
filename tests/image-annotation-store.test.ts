import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ImageAnnotation, SideChatThread } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const scratch = mkdtempSync(join(tmpdir(), "lh-image-annotation-store-"));
process.env.LH_DATA_DIR = scratch;
after(() => rmSync(scratch, { recursive: true, force: true }));
const { chatStore } = await import("../src/store/chats.ts");

const reference = { sessionId: "private-side-session", messageCount: 1, fingerprint: "a".repeat(64) };
const userMessage = (id: string, content: string): LhMessage => ({ id, role: "user", content, timestamp: 1 });

test("saveImageAnnotation preserves the side thread's private Antigravity resume state", () => {
	const chat = chatStore.createChat("Image annotation with native side continuation");
	chatStore.saveMessages(chat.id, [userMessage("m1", "Lesson input")]);
	const thread: SideChatThread = { id: "side1", open: true, createdAt: chat.createdAt,
		anchor: { messageId: "m1", partId: "m1-t0", blockIndex: 0, blockText: "Lesson input" },
		messages: [{ id: "q1", role: "user", text: "Side question", at: chat.createdAt }],
	};
	chatStore.updateSideChats(chat.id, () => [thread]);
	chatStore.saveSideAntigravityResume(chat.id, thread, undefined, reference);
	assert.deepEqual(chatStore.getSideAntigravityResume(chat.id, thread.id), reference);

	const imageId = "a".repeat(64);
	const annotation: ImageAnnotation = { ocrText: "Axis labels and the caption", description: null,
		model: "mistral:mistral-ocr-latest", annotatedAt: "2026-12-19T00:00:00.000Z" };
	// Regression: reading through getChat used to strip this private side ref
	// through publicSide before the annotation write persisted the projection.
	chatStore.saveImageAnnotation(chat.id, imageId, annotation);

	assert.deepEqual(chatStore.getSideAntigravityResume(chat.id, thread.id), reference,
		"an OCR annotation write must not destroy native side-thread continuation state");
	assert.deepEqual(chatStore.getChat(chat.id)?.imageAnnotations, { [imageId]: annotation });
});

test("listChats keeps OCR annotations and native resume state out of every summary", () => {
	const chat = chatStore.createChat("Summary privacy with OCR annotations and native resume");
	chatStore.saveMessages(chat.id, [userMessage("m1", "Lesson input")]);
	const thread: SideChatThread = { id: "side1", open: true, createdAt: chat.createdAt,
		anchor: { messageId: "m1", partId: "m1-t0", blockIndex: 0, blockText: "Lesson input" },
		messages: [{ id: "q1", role: "user", text: "Side question", at: chat.createdAt }],
	};
	chatStore.updateSideChats(chat.id, () => [thread]);
	chatStore.saveSideAntigravityResume(chat.id, thread, undefined, reference);
	chatStore.saveAntigravityResume(chat.id, reference);
	chatStore.saveImageAnnotation(chat.id, "b".repeat(64), { ocrText: "Private OCR text", description: null,
		model: "mistral:mistral-ocr-latest", annotatedAt: "2026-12-19T00:00:00.000Z" });

	const summary = chatStore.listChats().find((entry) => entry.id === chat.id);
	assert.ok(summary);
	for (const key of ["imageAnnotations", "imageSnapshots", "antigravityResume", "sideChats"]) {
		assert.equal(Object.hasOwn(summary!, key), false, `${key} must not reach the session list`);
	}
	assert.equal(JSON.stringify(summary).includes("Private OCR text"), false);
	assert.equal(JSON.stringify(summary).includes(reference.sessionId), false);
});
