/**
 * Mistral Vibe usage (src/agent/mistral-vibe/stream.ts): a turn's last response reports the
 * latest model call, from Vibe's `usage_update` notifications, not the turn's cumulative total.
 *
 * The runVibe seam spawns tests/fixtures/mistral-vibe/fake-vibe-acp.mjs, which scripts the
 * notifications and the `session/prompt` result, so the tool continuation and the fake's
 * image cap run end to end.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Message, Tool, ToolResultMessage } from "@earendil-works/pi-ai";

const DATA_DIR = mkdtempSync(join(tmpdir(), "vibe-usage-data-"));
process.env.LH_DATA_DIR = DATA_DIR;
test.after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const { toVibeModel } = await import("../src/agent/mistral-vibe/catalog.ts");
const { createMistralVibeStreamFunction, parseVibeUsageUpdate } = await import("../src/agent/mistral-vibe/stream.ts");
type RunVibe = import("../src/agent/mistral-vibe/launch.ts").RunVibe;

const FAKE_ACP = fileURLToPath(new URL("./fixtures/mistral-vibe/fake-vibe-acp.mjs", import.meta.url));

const VISION = toVibeModel({ id: "mistral-large-4-0", label: "Mistral Large 4", provider: null, max_context_length: 1_048_576, parameters: { reasoning: ["low", "medium", "high"] }, capabilities: { completion_chat: true, function_calling: true, vision: true } })!;

const ASK: Tool = { name: "ask_learner", description: "Ask the learner", parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } };
const HI: Message = { role: "user", content: "hi", timestamp: 0 };

function fakeRunner(scenario: unknown[]): RunVibe {
	return (options) => spawn(process.execPath, [FAKE_ACP], {
		cwd: options.cwd,
		env: { ...options.env, FAKE_VIBE_SCENARIO: JSON.stringify(scenario) },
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

function context(messages: Message[], tools: Tool[] = []) {
	return normalizeContext({ systemPrompt: "You are a tutor.", messages, tools });
}

/** One `session/prompt` to the fake on its own, without the adapter around it. */
function promptFake(prompt: unknown[]): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [FAKE_ACP], { stdio: "pipe" });
		const lines = createInterface({ input: child.stdout });
		child.once("close", () => reject(new Error("the fake exited without answering")));
		lines.once("line", (line) => {
			lines.close();
			child.kill();
			resolve(JSON.parse(line) as Record<string, unknown>);
		});
		child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1", prompt } })}\n`);
	});
}

test("only a usage_update with a finite used and completionTokens is a record", () => {
	const update = (fields: Record<string, unknown>) => ({ sessionId: "s1", update: { sessionUpdate: "usage_update", ...fields } });
	assert.deepEqual(parseVibeUsageUpdate(update({ used: 11, _meta: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } })), { used: 11, completionTokens: 1 });
	assert.equal(parseVibeUsageUpdate(update({ _meta: { completionTokens: 1 } })), null);
	assert.equal(parseVibeUsageUpdate(update({ used: 11 })), null);
	assert.equal(parseVibeUsageUpdate(update({ used: 11, _meta: { completionTokens: "1" } })), null);
	assert.equal(parseVibeUsageUpdate(update({ used: Number.POSITIVE_INFINITY, _meta: { completionTokens: 1 } })), null);
	assert.equal(parseVibeUsageUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } }), null);
});

test("a turn with several model calls reports the latest call's usage, not the cumulative total", async () => {
	const stream = createMistralVibeStreamFunction(fakeRunner([
		{ usage_update: { used: 11, promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
		{ usage_update: { used: 11, promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
		{ usage_update: { used: 15002, promptTokens: 15010, completionTokens: 3, totalTokens: 15013 } },
		{ stop: "end_turn", usage: { totalTokens: 15013, inputTokens: 15010, outputTokens: 3 } },
	]));
	const { message } = await collect(stream(VISION, context([HI])));
	assert.equal(message.stopReason, "stop");
	assert.equal(message.usage.totalTokens, 15002, "the latest call's prompt plus output");
	assert.equal(message.usage.input, 15000);
	assert.equal(message.usage.output, 2, "the cumulative output grew by two tokens since the previous update");
	assert.equal(message.usage.cacheRead, 0);
	assert.equal(message.usage.cacheWrite, 0);
});

test("a usage update that fails the number check is ignored and displaces nothing", async () => {
	const stream = createMistralVibeStreamFunction(fakeRunner([
		{ usage_update: { used: 11, promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
		{ usage_update: { promptTokens: 20, completionTokens: 2, totalTokens: 22 } },
		{ usage_update: { used: 32, promptTokens: 30, completionTokens: 3, totalTokens: 33 } },
		{ stop: "end_turn" },
	]));
	const { message } = await collect(stream(VISION, context([HI])));
	assert.equal(message.usage.totalTokens, 32);
	assert.equal(message.usage.output, 2, "measured against the last valid update, not the ignored one");
	assert.equal(message.usage.input, 30);
});

test("an output larger than the latest used keeps the input at zero", async () => {
	const stream = createMistralVibeStreamFunction(fakeRunner([
		{ usage_update: { used: 11, promptTokens: 11, completionTokens: 0, totalTokens: 11 } },
		{ usage_update: { used: 1, promptTokens: 0, completionTokens: 2, totalTokens: 2 } },
		{ stop: "end_turn", usage: { totalTokens: 2, inputTokens: 0, outputTokens: 2 } },
	]));
	const { message } = await collect(stream(VISION, context([HI])));
	assert.equal(message.usage.input, 0, "a prompt smaller than the output delta cannot be negative");
	assert.equal(message.usage.output, 2);
	assert.equal(message.usage.totalTokens, 1);
});

test("the recorded usage survives a tool continuation and still describes the latest call", async () => {
	const stream = createMistralVibeStreamFunction(fakeRunner([
		{ usage_update: { used: 11, promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
		{ call: { name: "ask_learner", arguments: { question: "Ready?" } } },
		{ usage_update: { used: 31, promptTokens: 30, completionTokens: 2, totalTokens: 32 } },
		{ stop: "end_turn", usage: { totalTokens: 32, inputTokens: 30, outputTokens: 2 } },
	]));
	const options = { sessionId: "vibe-session" };
	const first = await collect(stream(VISION, context([HI], [ASK]), options));
	assert.equal(first.message.stopReason, "toolUse");
	const call = first.message.content.find((block) => block.type === "toolCall");
	assert.ok(call && call.type === "toolCall");
	const result: ToolResultMessage = { role: "toolResult", toolCallId: call.id, toolName: "ask_learner", content: [{ type: "text", text: "Yes!" }], isError: false, timestamp: 0 };
	const second = await collect(stream(VISION, context([HI, first.message, result], [ASK]), options));
	assert.equal(second.message.stopReason, "stop");
	assert.deepEqual(second.message.content, [{ type: "text", text: "result: Yes!" }]);
	assert.equal(second.message.usage.totalTokens, 31);
	assert.equal(second.message.usage.output, 1);
	assert.equal(second.message.usage.input, 30);
	assert.equal(second.message.usage.cacheRead, 0);
});

test("without a usage update the prompt result's cumulative usage stays", async () => {
	const { message } = await collect(createMistralVibeStreamFunction(fakeRunner([{ say: "ok" }]))(VISION, context([HI])));
	assert.equal(message.usage.input, 200);
	assert.equal(message.usage.output, 80);
	assert.equal(message.usage.cacheRead, 1000);
	assert.equal(message.usage.totalTokens, 1280);
});

test("the fake refuses a prompt with nine image blocks, like Vibe's image cap", async () => {
	const image = { type: "image", mimeType: "image/png", data: "AA==" };
	const refused = await promptFake([{ type: "text", text: "Look" }, ...Array.from({ length: 9 }, () => image)]);
	assert.deepEqual(refused.error, { code: -31007, message: "Too many images: 9 > 8" });
	const accepted = await promptFake(Array.from({ length: 8 }, () => image));
	assert.equal(accepted.error, undefined, "eight images run the scenario");
});
