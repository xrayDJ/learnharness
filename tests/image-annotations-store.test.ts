import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chatStore } from "../src/store/chats.ts";
import type { ImageAnnotation } from "../src/core/contracts.ts";

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "lh-image-annotations-"));
const chats: string[] = [];
after(async () => {
	for (const id of chats) chatStore.deleteChat(id);
	await fs.rm(scratch, { recursive: true, force: true });
});
async function imageIdentity(name: string, bytes: Uint8Array) {
	const p = path.join(scratch, name);
	await fs.writeFile(p, bytes);
	return createHash("sha256").update(await fs.readFile(p)).digest("hex");
}
function newChat() { const chat = chatStore.createChat("Synthetic image annotations"); chats.push(chat.id); return chat; }
function analysis(ocrText: string): ImageAnnotation {
	return { ocrText, description: null, model: "mistral:mistral-ocr-latest", annotatedAt: "2026-12-19T00:00:00.000Z" };
}
const failure: ImageAnnotation = { error: "provider timeout", failedAt: "2026-12-19T00:05:00.000Z" };

describe("chat-record image annotations", () => {
	it("adds a first analysis to a record that holds no map", async () => {
		const chat = newChat();
		const imageId = await imageIdentity("first.png", Buffer.from("synthetic first image bytes"));
		assert.equal(chatStore.getChat(chat.id)!.imageAnnotations, undefined);
		chatStore.saveImageAnnotation(chat.id, imageId, analysis("Axis labels and the caption"));
		assert.deepEqual(chatStore.getChat(chat.id)!.imageAnnotations, { [imageId]: analysis("Axis labels and the caption") });
	});

	it("replaces the analysis for one image and keeps its siblings", async () => {
		const chat = newChat();
		const kept = await imageIdentity("kept.png", Buffer.from("synthetic kept image bytes"));
		const replaced = await imageIdentity("replaced.png", Buffer.from("synthetic replaced image bytes"));
		chatStore.saveImageAnnotation(chat.id, kept, analysis("Kept text"));
		chatStore.saveImageAnnotation(chat.id, replaced, analysis("Stale text"));
		chatStore.saveImageAnnotation(chat.id, replaced, failure);
		const annotations = chatStore.getChat(chat.id)!.imageAnnotations!;
		assert.equal(Object.keys(annotations).length, 2);
		assert.deepEqual(annotations[kept], analysis("Kept text"));
		assert.deepEqual(annotations[replaced], failure);
	});

	it("rejects an image id that is not a SHA-256 hex identity", () => {
		const chat = newChat();
		for (const imageId of ["", "../escape", chat.id, "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}g`, "A".repeat(64)]) {
			assert.throws(() => chatStore.saveImageAnnotation(chat.id, imageId, analysis("text")), /Invalid image annotation identity/);
		}
		assert.equal(chatStore.getChat(chat.id)!.imageAnnotations, undefined);
	});

	it("throws for an unknown chat", async () => {
		const imageId = await imageIdentity("unknown-chat.png", Buffer.from("synthetic unclaimed image bytes"));
		assert.throws(() => chatStore.saveImageAnnotation("chat_unknown_session", imageId, analysis("text")), /Chat not found: chat_unknown_session/);
	});

	it("stamps version 2 without touching updatedAt", async () => {
		const chat = newChat();
		const imageId = await imageIdentity("version.png", Buffer.from("synthetic versioned image bytes"));
		chatStore.saveImageAnnotation(chat.id, imageId, analysis("Version text"));
		const record = chatStore.getChat(chat.id)!;
		assert.equal(record.version, 2);
		assert.equal(record.updatedAt, chat.updatedAt, "annotation writes do not reorder the sidebar");
	});

	it("keeps the analysis through a later message save", async () => {
		const chat = newChat();
		const imageId = await imageIdentity("persisted.png", Buffer.from("synthetic persisted image bytes"));
		chatStore.saveImageAnnotation(chat.id, imageId, analysis("Persisted text"));
		chatStore.saveMessages(chat.id, []);
		const record = chatStore.getChat(chat.id)!;
		assert.notEqual(record.updatedAt, chat.updatedAt);
		assert.deepEqual(record.imageAnnotations![imageId], analysis("Persisted text"));
	});
});
