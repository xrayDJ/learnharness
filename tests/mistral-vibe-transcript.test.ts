/** Mistral Vibe prompt rendering (transcript.ts), ACP output parsing (stream.ts) and tool permissions. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Message } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

import type { ImageAnnotation } from "../src/core/contracts/chat.ts";

// The Vibe stream writes its turn folder under the data seam: set it before app modules load.
const DATA_DIR = mkdtempSync(join(tmpdir(), "vibe-transcript-data-"));
process.env.LH_DATA_DIR = DATA_DIR;
test.after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const { learnerImageId, toVibeInput } = await import("../src/agent/mistral-vibe/transcript.ts");
const { createMistralVibeStreamFunction, parseVibeChunk, parseVibeRunResult, refusePermission, withVibeImageContext } = await import("../src/agent/mistral-vibe/stream.ts");
const { toVibeModel } = await import("../src/agent/mistral-vibe/catalog.ts");
const { configOptionEntries } = await import("../src/agent/mistral-vibe/acp-connection.ts");
const { toVibeToolPermissions, VIBE_BUILTIN_TOOLS, VIBE_WEB_SEARCH_TOOL } = await import("../src/agent/mistral-vibe/cli-config.ts");
type RunVibe = import("../src/agent/mistral-vibe/launch.ts").RunVibe;

const FAKE_ACP = fileURLToPath(new URL("./fixtures/mistral-vibe/fake-vibe-acp.mjs", import.meta.url));

const VISION = toVibeModel({ id: "mistral-large-4-0", label: "Mistral Large 4", provider: null, max_context_length: 1_048_576, parameters: { reasoning: ["low", "medium", "high"] }, capabilities: { completion_chat: true, function_calling: true, vision: true } })!;

const RED = { type: "image" as const, data: "UkVE", mimeType: "image/png" };
const BLUE = { type: "image" as const, data: "QkxVRQ==", mimeType: "image/jpeg" };

function messages(list: Message[]): Message[] {
	return normalizeContext({ systemPrompt: "Tutor prompt", messages: list, tools: [] }).messages as Message[];
}

function fakeRunner(scenario: unknown[], record?: string): RunVibe {
	return (options) => spawn(process.execPath, [FAKE_ACP], {
		cwd: options.cwd,
		env: { ...options.env, FAKE_VIBE_SCENARIO: JSON.stringify(scenario), ...(record ? { FAKE_VIBE_RECORD: record } : {}) },
		stdio: "pipe",
	});
}

async function collect(stream: AssistantMessageEventStream): Promise<{ events: AssistantMessageEvent[]; message: AssistantMessage }> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	const last = events.at(-1)!;
	assert.ok(last.type === "done" || last.type === "error", `unexpected terminal ${last.type}`);
	return { events, message: last.type === "done" ? last.message : last.error };
}

type RecordedPrompt = { prompt: { type: string; text?: string; data?: string; mimeType?: string }[] };
const recordedPrompt = (file: string): RecordedPrompt["prompt"] =>
	(JSON.parse(readFileSync(file, "utf8")) as { requests: { method: string; params: RecordedPrompt }[] })
		.requests.find((request) => request.method === "session/prompt")!.params.prompt;

/** The image identity the transcript names and the chat keys annotations by, computed independently. */
const hashOf = (data: string) => createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");
const idOf = (data: string) => hashOf(data).slice(0, 16);

const OLDER = Array.from({ length: 12 }, (_, index) => ({
	type: "image" as const,
	data: Buffer.from(`learner image ${index + 1}`).toString("base64"),
	mimeType: index % 2 === 0 ? "image/png" : "image/jpeg",
}));

const ANNOTATIONS: Record<string, ImageAnnotation> = {
	[hashOf(OLDER[0]!.data)]: { ocrText: "x axis, y axis, a parabola", description: "A parabola on axes", model: "mistral-ocr-latest", annotatedAt: "2026-12-19T00:00:00.000Z" },
	[hashOf(OLDER[1]!.data)]: { ocrText: "sin | cos | tan", description: null, model: "mistral-ocr-latest", annotatedAt: "2026-12-19T00:01:00.000Z" },
	[hashOf(OLDER[2]!.data)]: { error: "provider timeout", failedAt: "2026-12-19T00:05:00.000Z" },
};

test("history replays as labelled text with every image inline at its place, tool results included", () => {
	const assistant: AssistantMessage = {
		role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "Show me." }, { type: "toolCall", id: "c1", name: "snap", arguments: { n: 1 } }],
		api: "x", provider: "x", model: "x", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 0,
	};
	const input = toVibeInput(messages([
		{ role: "user", content: [{ type: "text", text: "Look" }, RED], timestamp: 0 },
		assistant,
		{ role: "toolResult", toolCallId: "c1", toolName: "snap", content: [BLUE], isError: false, timestamp: 0 },
	]), true);
	assert.equal(input.systemPrompt, "Tutor prompt");
	assert.deepEqual(input.prompt, [
		{ type: "text", text: "[user]\nLook" },
		{ type: "image", mimeType: "image/png", data: RED.data },
		{ type: "text", text: ["", "[assistant]\nShow me.", "[tool call snap] {\"n\":1}", "[tool result snap]\n"].join("\n\n") },
		{ type: "image", mimeType: "image/jpeg", data: BLUE.data },
	]);
});

test("a first message is unlabelled, and a text-only model gets omission notes", () => {
	const first = toVibeInput(messages([{ role: "user", content: "hello", timestamp: 0 }]), true);
	assert.deepEqual(first.prompt, [{ type: "text", text: "hello" }]);
	const textOnly = toVibeInput(messages([{ role: "user", content: [RED, { type: "text", text: "?" }], timestamp: 0 }]), false);
	assert.deepEqual(textOnly.prompt, [{ type: "text", text: "[image omitted: this model can't view images]\n?" }]);
});

test("ACP output: message and thought chunks only, and the prompt result with cached reads apart", () => {
	const update = (sessionUpdate: string, content: unknown, messageId?: string) => ({ sessionId: "s", update: { sessionUpdate, content, ...(messageId ? { messageId } : {}) } });
	assert.deepEqual(parseVibeChunk(update("agent_message_chunk", { type: "text", text: "Hi" }, "m1")), { kind: "text", messageId: "m1", text: "Hi" });
	assert.deepEqual(parseVibeChunk(update("agent_thought_chunk", { type: "text", text: "hmm" })), { kind: "thinking", messageId: "", text: "hmm" });
	assert.equal(parseVibeChunk(update("agent_message_chunk", { type: "image", data: "x" })), null);
	assert.equal(parseVibeChunk(update("tool_call", { type: "text", text: "x" })), null);
	assert.equal(parseVibeChunk(update("user_message_chunk", { type: "text", text: "x" })), null);
	assert.deepEqual(parseVibeRunResult({ stopReason: "end_turn", usage: { totalTokens: 12, inputTokens: 10, outputTokens: 2, cachedReadTokens: 4 } }),
		{ stopReason: "end_turn", usage: { input: 6, output: 2, cacheRead: 4, cacheWrite: 0, total: 12 } });
	assert.deepEqual(parseVibeRunResult({ stopReason: "cancelled" }), { stopReason: "cancelled", usage: null });
	assert.deepEqual(parseVibeRunResult({}), { stopReason: "", usage: null });
});

test("permission requests are refused with a reject option, or cancelled when none is offered", () => {
	const options = [{ optionId: "a", kind: "allow_once" }, { optionId: "always", kind: "reject_always" }, { optionId: "once", kind: "reject_once" }];
	assert.deepEqual(refusePermission({ options }), { outcome: { outcome: "selected", optionId: "once" } });
	assert.deepEqual(refusePermission({ options: options.slice(0, 2) }), { outcome: { outcome: "selected", optionId: "always" } });
	assert.deepEqual(refusePermission({ options: [{ optionId: "a", kind: "allow_once" }] }), { outcome: { outcome: "cancelled" } });
	assert.deepEqual(refusePermission({}), { outcome: { outcome: "cancelled" } });
});

test("config option entries carry each value, its name when it has one, its description and its _meta", () => {
	const options = [{ id: "mode", options: [{ value: "ask" }] }, { id: "model", options: [{ value: "a", name: "A", description: "provider-a", _meta: { thinking_levels: ["low"] } }, { value: "b" }, { name: "no value" }, { value: 7 }] }];
	assert.deepEqual(configOptionEntries(options, "model"), [
		{ value: "a", name: "A", description: "provider-a", meta: { thinking_levels: ["low"] } },
		{ value: "b", name: "b", description: "", meta: {} },
	]);
	assert.deepEqual(configOptionEntries(options, "thinking"), []);
});

test("tool permissions: bridge tools always, every built-in never, bridge names win", () => {
	const table = toVibeToolPermissions(["learnharness_ask", "learnharness_read"]);
	for (const name of VIBE_BUILTIN_TOOLS) assert.equal(table[name]?.permission, "never", name);
	assert.deepEqual(table.web_fetch, { permission: "never", source: "off" }, "Vibe 3.2.5 offers its native web fetch whatever the permission; only `off` removes it");
	assert.equal(table.learnharness_ask?.permission, "always");
	assert.equal(table.learnharness_read?.permission, "always");
	assert.ok(VIBE_BUILTIN_TOOLS.includes("web_fetch") && VIBE_BUILTIN_TOOLS.includes("bash") && VIBE_BUILTIN_TOOLS.includes("run_typescript"));
	assert.ok(VIBE_BUILTIN_TOOLS.includes(VIBE_WEB_SEARCH_TOOL), "Vibe's own web search is a built-in");
	// A research turn runs Vibe's web search: the one built-in allowed, and only there.
	const research = toVibeToolPermissions([], true);
	for (const name of VIBE_BUILTIN_TOOLS) assert.equal(research[name]?.permission, name === VIBE_WEB_SEARCH_TOOL ? "always" : "never", name);
});

// ─── Image identity and the earlier-image text (learner images, Vibe) ────────

test("an image's transcript id is the start of its SHA-256, and annotations key by the full hash", () => {
	for (const image of OLDER) {
		assert.equal(learnerImageId(image.data), idOf(image.data));
		assert.match(learnerImageId(image.data), /^[0-9a-f]{16}$/);
	}
});

test("a vision model sees its newest eight images and every older one as its annotation text", () => {
	const input = toVibeInput(messages([{ role: "user", content: [{ type: "text", text: "Twelve pictures." }, ...OLDER], timestamp: 0 }]), true, { imageAnnotations: ANNOTATIONS, canViewEarlierImage: true });
	const images = input.prompt.filter((block) => block.type === "image");
	assert.deepEqual(images.map((block) => block.data), OLDER.slice(4).map((image) => image.data), "the newest eight, in order");
	assert.deepEqual(images.map((block) => block.mimeType), OLDER.slice(4).map((image) => image.mimeType));
	assert.equal(input.prompt.filter((block) => block.type === "text").length, 1, "every replacement joins the transcript text at its place");
	const text = input.prompt.map((block) => block.type === "text" ? block.text : "").join("");
	assert.ok(text.includes(`[Earlier image ${idOf(OLDER[0]!.data)}: A parabola on axes]\nx axis, y axis, a parabola`), "a description heads the OCR text");
	assert.ok(text.includes(`[Earlier image ${idOf(OLDER[1]!.data)}]\nsin | cos | tan`), "no description leaves just the id");
	const omitted = (data: string) => `[Earlier image ${idOf(data)} omitted: no description is available; call view_learner_image to see it.]`;
	assert.ok(text.includes(omitted(OLDER[2]!.data)), "a failed annotation has no description");
	assert.ok(text.includes(omitted(OLDER[3]!.data)), "a missing annotation has no description");
	assert.equal(text.split("[Earlier image ").length - 1, 4, "four earlier images, each named once");
	assert.ok(text.startsWith("Twelve pictures.\n[Earlier image "), "a lone message stays unlabelled, its replacements at their places");
});

test("fewer than eight images all go inline", () => {
	const input = toVibeInput(messages([{ role: "user", content: [...OLDER.slice(0, 5)], timestamp: 0 }]), true, { imageAnnotations: ANNOTATIONS, canViewEarlierImage: true });
	assert.deepEqual(input.prompt, OLDER.slice(0, 5).map((image) => ({ type: "image", mimeType: image.mimeType, data: image.data })));
});

test("a text-only model gets the annotation text for annotated images and the omission marker for the others", () => {
	const input = toVibeInput(messages([{ role: "user", content: [{ type: "text", text: "Twelve pictures." }, ...OLDER], timestamp: 0 }]), false, { imageAnnotations: ANNOTATIONS, canViewEarlierImage: false });
	assert.ok(input.prompt.every((block) => block.type === "text"), "no image block reaches a text-only model");
	const text = input.prompt.map((block) => block.type === "text" ? block.text : "").join("");
	assert.ok(text.includes(`[Earlier image ${idOf(OLDER[0]!.data)}: A parabola on axes]\nx axis, y axis, a parabola`));
	assert.ok(text.includes(`[Earlier image ${idOf(OLDER[1]!.data)}]\nsin | cos | tan`));
	assert.equal(text.split("[Earlier image ").length - 1, 2, "only the successful annotations carry text");
	assert.equal(text.split("[image omitted: this model can't view images]").length - 1, 10, "every other image keeps the marker");
});

test("an annotation with empty OCR text leaves only its first line", () => {
	const image = { type: "image" as const, data: Buffer.from("sketch").toString("base64"), mimeType: "image/png" };
	const described = toVibeInput(messages([{ role: "user", content: [image], timestamp: 0 }]), false, {
		imageAnnotations: { [hashOf(image.data)]: { ocrText: "", description: "A hand sketch", model: "mistral-ocr-latest", annotatedAt: "2026-12-19T00:00:00.000Z" } },
		canViewEarlierImage: false,
	});
	assert.deepEqual(described.prompt, [{ type: "text", text: `[Earlier image ${idOf(image.data)}: A hand sketch]` }]);
	const bare = toVibeInput(messages([{ role: "user", content: [image], timestamp: 0 }]), false, {
		imageAnnotations: { [hashOf(image.data)]: { ocrText: "", description: null, model: "mistral-ocr-latest", annotatedAt: "2026-12-19T00:00:00.000Z" } },
		canViewEarlierImage: false,
	});
	assert.deepEqual(bare.prompt, [{ type: "text", text: `[Earlier image ${idOf(image.data)}]` }]);
});

test("a run with twelve images reaches the fake with the newest eight and no image-limit refusal", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "vibe-transcript-run-"));
	const record = join(dir, "record.json");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const picture = { role: "user" as const, content: [...OLDER], timestamp: 0 };
	const context = normalizeContext({ systemPrompt: "Tutor prompt", messages: [picture], tools: [] });
	const eight = OLDER.slice(4).map((image) => image.data);
	const imageContext = { imageAnnotations: ANNOTATIONS, canViewEarlierImage: true };
	const run = async (stream: ReturnType<typeof createMistralVibeStreamFunction>) => {
		const { message } = await collect(stream(VISION, context, undefined, imageContext));
		assert.equal(message.stopReason, "stop", `unexpected failure: ${message.errorMessage ?? ""}`);
		assert.equal(message.errorMessage, undefined, "the fake's eight-image guard did not fire");
		const prompt = recordedPrompt(record);
		assert.deepEqual(prompt.filter((block) => block.type === "image").map((block) => block.data), eight);
		const text = prompt.filter((block) => block.type === "text").map((block) => block.text).join("");
		assert.ok(text.includes(`[Earlier image ${idOf(OLDER[0]!.data)}: A parabola on axes]\nx axis, y axis, a parabola`));
		assert.ok(text.includes(`[Earlier image ${idOf(OLDER[2]!.data)} omitted: no description is available; call view_learner_image to see it.]`));
	};
	await run(createMistralVibeStreamFunction(fakeRunner([{ say: "ok" }], record)));
	await run(withVibeImageContext(createMistralVibeStreamFunction(fakeRunner([{ say: "ok" }], record)), imageContext));
});

test("a raw stream without the conversation's image context omits the ninth image neutrally and never names the tool", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "vibe-transcript-run-"));
	const record = join(dir, "record.json");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const nine = OLDER.slice(0, 9);
	const picture = { role: "user" as const, content: [...nine], timestamp: 0 };
	const context = normalizeContext({ systemPrompt: "Tutor prompt", messages: [picture], tools: [] });
	const { message } = await collect(createMistralVibeStreamFunction(fakeRunner([{ say: "ok" }], record))(VISION, context));
	assert.equal(message.stopReason, "stop", `unexpected failure: ${message.errorMessage ?? ""}`);
	assert.equal(message.errorMessage, undefined, "the fake's eight-image guard did not fire");
	const prompt = recordedPrompt(record);
	assert.deepEqual(prompt.filter((block) => block.type === "image").map((block) => block.data), nine.slice(1).map((image) => image.data), "the newest eight, in order");
	const text = prompt.filter((block) => block.type === "text").map((block) => block.text).join("");
	assert.ok(text.includes(`[Earlier image ${idOf(nine[0]!.data)} omitted: no description is available.]`), "the ninth image keeps the neutral text");
	assert.ok(!text.includes("view_learner_image"), "a stream without the tool's context must not name it");
});

test("the conversation's image context keeps the tool sentence on a raw stream", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "vibe-transcript-run-"));
	const record = join(dir, "record.json");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const nine = OLDER.slice(0, 9);
	const picture = { role: "user" as const, content: [...nine], timestamp: 0 };
	const context = normalizeContext({ systemPrompt: "Tutor prompt", messages: [picture], tools: [] });
	const stream = withVibeImageContext(createMistralVibeStreamFunction(fakeRunner([{ say: "ok" }], record)), { canViewEarlierImage: true });
	const { message } = await collect(stream(VISION, context));
	assert.equal(message.stopReason, "stop", `unexpected failure: ${message.errorMessage ?? ""}`);
	const text = recordedPrompt(record).filter((block) => block.type === "text").map((block) => block.text).join("");
	assert.ok(text.includes(`[Earlier image ${idOf(nine[0]!.data)} omitted: no description is available; call view_learner_image to see it.]`), "the teacher, prober and practice agents hold the tool");
});
