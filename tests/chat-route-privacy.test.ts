import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ImageAnnotation, SideChatThread } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const scratch = mkdtempSync(join(tmpdir(), "lh-chat-route-privacy-"));
process.env.LH_DATA_DIR = scratch;
process.env.LH_AUTH_FILE = join(scratch, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}", { mode: 0o600 });
after(() => rmSync(scratch, { recursive: true, force: true }));
const { chatStore } = await import("../src/store/chats.ts");
const { GET } = await import("../app/api/chats/[id]/route.ts");

test("chat GET omits image pools, OCR annotations and native resume keys but keeps public projections", async () => {
	const chat = chatStore.createChat("Private chat route fixture");
	const messages: LhMessage[] = [{ id: "m1", role: "user", content: "Public lesson input", timestamp: 1 }];
	chatStore.saveMessages(chat.id, messages);
	const image = { mimeType: "image/png" as const, data: Buffer.from("private image bytes").toString("base64"), width: 1, height: 1 };
	const imageId = createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex");
	chatStore.saveImageSnapshot(chat.id, imageId, image);
	const annotation: ImageAnnotation = { ocrText: "Private OCR text", description: null,
		model: "mistral:mistral-ocr-latest", annotatedAt: chat.createdAt };
	// Seed the annotation before adding resume state so this route test does
	// not depend on the separate saveImageAnnotation preservation regression.
	chatStore.saveImageAnnotation(chat.id, imageId, annotation);
	const thread: SideChatThread = { id: "side1", open: true, createdAt: chat.createdAt,
		anchor: { messageId: "m1", partId: "m1-t0", blockIndex: 0, blockText: "Public lesson input" },
		messages: [{ id: "q1", role: "user", text: "Public side question", at: chat.createdAt }],
	};
	chatStore.updateSideChats(chat.id, () => [thread]);
	const mainReference = { sessionId: "private-main-session", messageCount: 1, fingerprint: "a".repeat(64) };
	const sideReference = { sessionId: "private-side-session", messageCount: 1, fingerprint: "b".repeat(64) };
	chatStore.saveSideAntigravityResume(chat.id, thread, undefined, sideReference);
	chatStore.saveAntigravityResume(chat.id, mainReference);

	const stored = chatStore.getChat(chat.id)!;
	assert.deepEqual(stored.imageSnapshots?.[imageId], image);
	assert.deepEqual(stored.imageAnnotations?.[imageId], annotation);
	assert.deepEqual(stored.antigravityResume, mainReference);
	assert.deepEqual(chatStore.getSideAntigravityResume(chat.id, thread.id), sideReference);

	const response = await GET(new Request(`http://localhost/api/chats/${chat.id}`), { params: Promise.resolve({ id: chat.id }) });
	assert.equal(response.status, 200);
	const body = await response.json();
	const wire = JSON.stringify(body);
	for (const key of ["imageAnnotations", "imageSnapshots", "antigravityResume"]) {
		assert(!wire.includes(`"${key}"`), `GET response must not contain the private ${key} key at any depth`);
	}
	assert(!wire.includes(mainReference.sessionId));
	assert(!wire.includes(sideReference.sessionId));
	assert.deepEqual(body.messages, messages, "GET still returns the projected native messages");
	assert.deepEqual(body.sideChats, [thread], "GET still returns the projected public side threads");
	assert.deepEqual(chatStore.getSideAntigravityResume(chat.id, thread.id), sideReference, "the privacy projection is read-only");
});
