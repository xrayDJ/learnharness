/** Mistral Vibe prompt rendering (transcript.ts), ACP output parsing (stream.ts) and tool permissions. */
import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

import { toVibeInput } from "../src/agent/mistral-vibe/transcript.ts";
import { parseVibeChunk, parseVibeRunResult, refusePermission } from "../src/agent/mistral-vibe/stream.ts";
import { configOptionValues } from "../src/agent/mistral-vibe/acp-connection.ts";
import { toVibeToolPermissions, VIBE_BUILTIN_TOOLS } from "../src/agent/mistral-vibe/cli-config.ts";

const RED = { type: "image" as const, data: "UkVE", mimeType: "image/png" };
const BLUE = { type: "image" as const, data: "QkxVRQ==", mimeType: "image/jpeg" };

function messages(list: Message[]): Message[] {
	return normalizeContext({ systemPrompt: "Tutor prompt", messages: list, tools: [] }).messages as Message[];
}

test("history replays as labelled text; images before the newest learner message become numbered markers", () => {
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
	// The newest learner message is the first one here, so its image goes inline; the tool's image is older-style: a marker.
	assert.deepEqual(input.images, [BLUE]);
	assert.deepEqual(input.prompt, [
		{ type: "text", text: "[user]\nLook" },
		{ type: "image", mimeType: "image/png", data: RED.data },
		{ type: "text", text: ["", "[assistant]\nShow me.", "[tool call snap] {\"n\":1}", "[tool result snap]\n[image 1 — call view_image with id 1 to see it]"].join("\n\n") },
	]);
});

test("a first message is unlabelled, and a text-only model gets omission notes and no image table", () => {
	const first = toVibeInput(messages([{ role: "user", content: "hello", timestamp: 0 }]), true);
	assert.deepEqual(first.prompt, [{ type: "text", text: "hello" }]);
	const textOnly = toVibeInput(messages([{ role: "user", content: [RED, { type: "text", text: "?" }], timestamp: 0 }]), false);
	assert.deepEqual(textOnly.prompt, [{ type: "text", text: "[image omitted: this model can't view images]\n?" }]);
	assert.deepEqual(textOnly.images, []);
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

test("config option values come from a select option's entries", () => {
	const options = [{ id: "mode", options: [{ value: "ask" }] }, { id: "model", options: [{ value: "a", name: "A" }, { value: "b" }, { name: "no value" }] }];
	assert.deepEqual(configOptionValues(options, "model"), ["a", "b"]);
	assert.deepEqual(configOptionValues(options, "thinking"), []);
});

test("tool permissions: bridge tools always, every built-in never, bridge names win", () => {
	const table = toVibeToolPermissions(["learnharness_ask", "learnharness_view_image"]);
	for (const name of VIBE_BUILTIN_TOOLS) assert.equal(table[name]?.permission, "never", name);
	assert.equal(table.learnharness_ask?.permission, "always");
	assert.equal(table.learnharness_view_image?.permission, "always");
	assert.ok(VIBE_BUILTIN_TOOLS.includes("web_fetch") && VIBE_BUILTIN_TOOLS.includes("bash") && VIBE_BUILTIN_TOOLS.includes("run_typescript"));
});
