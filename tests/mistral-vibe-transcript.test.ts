/** Mistral Vibe prompt rendering (src/agent/mistral-vibe/transcript.ts) and entry parsing. */
import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

import { toVibeInput } from "../src/agent/mistral-vibe/transcript.ts";
import { parseVibeEntry, parseVibeExport } from "../src/agent/mistral-vibe/entries.ts";
import { toVibeToolPermissions, VIBE_BUILTIN_TOOLS } from "../src/agent/mistral-vibe/cli-config.ts";

const RED = { type: "image" as const, data: "UkVE", mimeType: "image/png" };
const BLUE = { type: "image" as const, data: "QkxVRQ==", mimeType: "image/jpeg" };

function messages(list: Message[]): Message[] {
	return normalizeContext({ systemPrompt: "Tutor prompt", messages: list, tools: [] }).messages as Message[];
}

test("history replays as labelled text with numbered image markers across user and tool messages", () => {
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
	assert.deepEqual(input.images, [RED, BLUE]);
	assert.equal(input.prompt, [
		"[user]\nLook\n[image 1 — call view_image with id 1 to see it]",
		"[assistant]\nShow me.",
		"[tool call snap] {\"n\":1}",
		"[tool result snap]\n[image 2 — call view_image with id 2 to see it]",
	].join("\n\n"));
});

test("a first message is unlabelled, and a text-only model gets omission notes and no image table", () => {
	const first = toVibeInput(messages([{ role: "user", content: "hello", timestamp: 0 }]), true);
	assert.equal(first.prompt, "hello");
	const textOnly = toVibeInput(messages([{ role: "user", content: [RED, { type: "text", text: "?" }], timestamp: 0 }]), false);
	assert.equal(textOnly.prompt, "[image omitted: this model can't view images]\n?");
	assert.deepEqual(textOnly.images, []);
});

test("entries: reasoning and assistant text count, settled only; others contribute nothing", () => {
	assert.deepEqual(parseVibeEntry('{"id":"r","generationStatus":"completed","type":"reasoning","text":"hmm"}'), { id: "r", event: { type: "thinking", text: "hmm" } });
	assert.deepEqual(parseVibeEntry('{"id":"a","type":"message","role":"assistant","content":[{"type":"text","text":"Hi "},{"type":"image"},{"type":"text","text":"there"}]}'),
		{ id: "a", event: { type: "text", text: "Hi there" } });
	assert.deepEqual(parseVibeEntry('{"id":"u","type":"message","role":"user","content":[{"type":"text","text":"x"}]}'), { id: "u", event: null });
	assert.deepEqual(parseVibeEntry('{"id":"e","type":"effect"}'), { id: "e", event: null });
	assert.equal(parseVibeEntry('{"id":"p","generationStatus":"streaming","type":"reasoning","text":"..."}'), null);
	assert.equal(parseVibeEntry('{"type":"message"}'), null);
	assert.throws(() => parseVibeEntry("not json"));
});

test("export.json: outcome, error message and usage counts", () => {
	assert.deepEqual(parseVibeExport('{"outcome":"finished","error":null,"usage":{"input_tokens":10,"output_tokens":2,"cached_input_tokens":4}}'),
		{ outcome: "finished", error: undefined, inputTokens: 10, outputTokens: 2, cachedInputTokens: 4 });
	assert.equal(parseVibeExport('{"outcome":"error","error":{"message":"nope"}}')?.error, "nope");
	assert.equal(parseVibeExport('{"outcome":"error","error":"plain"}')?.error, "plain");
	assert.equal(parseVibeExport('{"usage":{}}'), null);
	assert.equal(parseVibeExport("{"), null);
});

test("tool permissions: bridge tools always, every built-in never, bridge names win", () => {
	const table = toVibeToolPermissions(["learnharness_ask", "learnharness_view_image"]);
	for (const name of VIBE_BUILTIN_TOOLS) assert.equal(table[name]?.permission, "never", name);
	assert.equal(table.learnharness_ask?.permission, "always");
	assert.equal(table.learnharness_view_image?.permission, "always");
	assert.ok(VIBE_BUILTIN_TOOLS.includes("web_fetch") && VIBE_BUILTIN_TOOLS.includes("bash") && VIBE_BUILTIN_TOOLS.includes("run_typescript"));
});
