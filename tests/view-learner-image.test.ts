/** view_learner_image: the pixels behind an earlier image's transcript text,
 *  and its availability on the three conversation agents. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "../src/agent/models.ts";
import type { AgentBuildOptions } from "../src/agent/teacher-agent.ts";

// Set the data/auth seams BEFORE importing app modules. Do not read local
// keys, recordings, or learner sessions, even if a dev server is running.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-view-learner-image-"));
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
process.env = {
	...(originalEnv.NODE_TEST_CONTEXT ? { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT } : {}),
	...(originalEnv.NODE_OPTIONS ? { NODE_OPTIONS: originalEnv.NODE_OPTIONS } : {}),
	NODE_ENV: "test",
	LH_DATA_DIR: path.join(scratch, "data"),
	LH_AUTH_FILE: path.join(scratch, "auth.json"),
	HOME: path.join(scratch, "home"),
};
globalThis.fetch = async () => { throw new Error("CLOSED: unexpected network request"); };
after(() => {
	process.env = originalEnv;
	globalThis.fetch = originalFetch;
	fs.rmSync(scratch, { recursive: true, force: true });
});

const { createViewLearnerImageTool, VIEW_LEARNER_IMAGE_TOOL } = await import("../src/agent/tools/view-learner-image.ts");
const { createPracticeAgent, createProberAgent, createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { newThinkingMessage } = await import("../src/core/native-messages.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");

function scripted(provider: string, id: string): PiEngine {
	const faux = createFauxCore({ provider, models: [{ id }] });
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

/** The id the transcript names an image by, computed independently of the tool. */
const idOf = (data: string) => createHash("sha256").update(Buffer.from(data, "base64")).digest("hex").slice(0, 16);

describe("createViewLearnerImageTool", () => {
	const images = [
		{ id: "0123456789abcdef", data: "cmVk", mimeType: "image/png" },
		{ id: "fedcba9876543210", data: "Ymx1ZQ==", mimeType: "image/jpeg" },
	];

	it("returns a known image's full pixels with its mime type", async () => {
		const tool = createViewLearnerImageTool(images);
		assert.equal(tool.name, VIEW_LEARNER_IMAGE_TOOL);
		const result = await tool.execute("call-1", { image_id: images[1]!.id });
		assert.deepEqual(result.content, [
			{ type: "text", text: "Earlier image fedcba9876543210" },
			{ type: "image", data: "Ymx1ZQ==", mimeType: "image/jpeg" },
		]);
	});

	it("names the valid ids for an unknown one, and says none when the conversation has no image", async () => {
		const unknown = await createViewLearnerImageTool(images).execute("call-2", { image_id: "ffffffffffffffff" });
		assert.deepEqual(unknown.content, [
			{ type: "text", text: "No image has the id ffffffffffffffff. Valid image ids: 0123456789abcdef, fedcba9876543210." },
		]);
		const none = await createViewLearnerImageTool([]).execute("call-3", { image_id: "ffffffffffffffff" });
		assert.deepEqual(none.content, [{ type: "text", text: "No image has the id ffffffffffffffff. Valid image ids: none." }]);
	});
});

describe("view_learner_image availability on the conversation agents", () => {
	const RED = { type: "image" as const, data: Buffer.from("red pixels").toString("base64"), mimeType: "image/png" };
	const BLUE = { type: "image" as const, data: Buffer.from("blue pixels").toString("base64"), mimeType: "image/jpeg" };
	// Two learner turns; the first picture repeats, so the tool lists it once.
	const messages: AgentMessage[] = [
		{ role: "user", content: [{ type: "text", text: "Look at this." }, RED], timestamp: 0 },
		{ role: "user", content: [BLUE, RED], timestamp: 1 },
	];
	const chatId = chatStore.createChat("View learner image gate").id;
	const factories = {
		prober: (opts: AgentBuildOptions) => createProberAgent({ chatId, chatStore, jobStore, deliver: () => {}, spawn: () => {} }, opts),
		teacher: (opts: AgentBuildOptions) => createTeacherAgent({ chatId, chatStore, jobStore, spawn: () => {} }, opts),
		practice: (opts: AgentBuildOptions) => createPracticeAgent({ chatId, chatStore }, opts),
	};

	it("Mistral Vibe: teacher, prober and practice all offer the learner's distinct images in order", async () => {
		const engine = scripted("mistral-vibe", "mistral-large-4-0");
		for (const [kind, factory] of Object.entries(factories)) {
			const tool = factory({ engine, messages }).state.tools.find((candidate) => candidate.name === VIEW_LEARNER_IMAGE_TOOL);
			assert.ok(tool, kind);
			const known = await tool.execute("call", { image_id: idOf(BLUE.data) });
			assert.deepEqual(known.content, [
				{ type: "text", text: `Earlier image ${idOf(BLUE.data)}` },
				{ type: "image", data: BLUE.data, mimeType: BLUE.mimeType },
			], kind);
			const unknown = await tool.execute("call", { image_id: "ffffffffffffffff" });
			assert.deepEqual(unknown.content, [
				{ type: "text", text: `No image has the id ffffffffffffffff. Valid image ids: ${idOf(RED.data)}, ${idOf(BLUE.data)}.` },
			], kind);
		}
	});

	it("Mistral Vibe: a custom marker's image resolves too, since the transcript shows its id", async () => {
		const engine = scripted("mistral-vibe", "mistral-large-4-0");
		const GREEN = { type: "image" as const, data: Buffer.from("green pixels").toString("base64"), mimeType: "image/png" };
		const marker = newThinkingMessage("problem-call", "my working", [GREEN]);
		const agent = factories.teacher({ engine, messages: [...messages, marker] });
		const tool = agent.state.tools.find((candidate) => candidate.name === VIEW_LEARNER_IMAGE_TOOL);
		assert.ok(tool);
		const known = await tool.execute("call", { image_id: idOf(GREEN.data) });
		assert.deepEqual(known.content, [
			{ type: "text", text: `Earlier image ${idOf(GREEN.data)}` },
			{ type: "image", data: GREEN.data, mimeType: GREEN.mimeType },
		]);
		const unknown = await tool.execute("call", { image_id: "ffffffffffffffff" });
		assert.deepEqual(unknown.content, [
			{ type: "text", text: `No image has the id ffffffffffffffff. Valid image ids: ${idOf(RED.data)}, ${idOf(BLUE.data)}, ${idOf(GREEN.data)}.` },
		]);
	});

	it("any other provider: no kind offers it", () => {
		const engine = scripted("openrouter", "z-ai/glm-5.3-flash");
		for (const [kind, factory] of Object.entries(factories)) {
			assert.ok(!factory({ engine, messages }).state.tools.some((tool) => tool.name === VIEW_LEARNER_IMAGE_TOOL), kind);
		}
	});

	it("an explicit test registry stays caller-owned, even on Vibe", () => {
		const engine = scripted("mistral-vibe", "mistral-large-4-0");
		const agent = createTeacherAgent(undefined, { engine, messages, tools: {} });
		assert.ok(!agent.state.tools.some((tool) => tool.name === VIEW_LEARNER_IMAGE_TOOL));
	});
});
