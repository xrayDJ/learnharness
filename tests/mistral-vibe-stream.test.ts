/**
 * Mistral Vibe stream function (src/agent/mistral-vibe/stream.ts).
 *
 * The runVibe seam spawns tests/fixtures/mistral-vibe/fake-vibe.mjs, which prints
 * scripted headless entries and calls the real MCP bridge through VIBE_MCP_SERVERS,
 * so argv, env, prompt files, stdout lines, export.json, exit and kill run end to end.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Message, Model, Tool, ToolResultMessage } from "@earendil-works/pi-ai";

import { toVibeModel } from "../src/agent/mistral-vibe/catalog.ts";
import { createMistralVibeStreamFunction } from "../src/agent/mistral-vibe/stream.ts";
import { VibeLaunchError, type RunVibe } from "../src/agent/mistral-vibe/launch.ts";
import { MistralVibeError } from "../src/agent/mistral-vibe/constants.ts";
import { authEnvRecord } from "../src/core/auth-env.ts";

const FAKE_VIBE = fileURLToPath(new URL("./fixtures/mistral-vibe/fake-vibe.mjs", import.meta.url));

const VISION = toVibeModel({ id: "mistral-large-4-0", label: "Mistral Large 4", provider: null, max_context_length: 1_048_576, parameters: { reasoning: ["low", "medium", "high"] }, capabilities: { completion_chat: true, function_calling: true, vision: true } })!;
const TEXT_ONLY = toVibeModel({ id: "zai-glm-5-3", label: "GLM 5.3", provider: null, max_context_length: 1_048_576, parameters: { reasoning: ["low", "high", "max"] }, capabilities: { vision: false } })!;

const ASK: Tool = { name: "ask_learner", description: "Ask the learner", parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } };
const HI: Message = { role: "user", content: "hi", timestamp: 0 };
const FINISHED = { outcome: "finished", stop_reason: "end_turn", error: null, usage: { input_tokens: 1200, output_tokens: 80, cached_input_tokens: 1000, total_tokens: 1280 } };

const reasoning = (id: string, text: string) => ({ entry: { id, generationStatus: "completed", type: "reasoning", text, summary: [] } });
const assistant = (id: string, text: string) => ({ entry: { id, generationStatus: "completed", type: "message", role: "assistant", content: [{ type: "text", text }] } });
const user = (id: string, text: string) => ({ entry: { id, generationStatus: "completed", type: "message", role: "user", content: [{ type: "text", text }] } });

type Run = { args: string[]; env: NodeJS.ProcessEnv; cwd: string };

function fakeRunner(scenario: unknown[], record?: string, runs: Run[] = []): RunVibe {
	return (args, options) => {
		runs.push({ args, env: options.env, cwd: options.cwd });
		return spawn(process.execPath, [FAKE_VIBE, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_VIBE_SCENARIO: JSON.stringify(scenario), ...(record ? { FAKE_VIBE_RECORD: record } : {}) },
			stdio: "pipe",
		});
	};
}

async function collect(stream: AssistantMessageEventStream): Promise<{ events: AssistantMessageEvent[]; message: AssistantMessage }> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	const last = events.at(-1)!;
	assert.ok(last.type === "done" || last.type === "error", `unexpected terminal ${last.type}`);
	return { events, message: last.type === "done" ? last.message : last.error };
}

function context(messages: Message[], tools: Tool[] = [], systemPrompt = "You are a tutor.") {
	return normalizeContext({ systemPrompt, messages, tools });
}

function scratch(t: test.TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "vibe-stream-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("a plain reply maps reasoning and text entries, skips user/effect entries, and takes usage from export.json", async () => {
	const stream = createMistralVibeStreamFunction(fakeRunner([
		user("u1", "hi"),
		reasoning("r1", "Thinking about it."),
		{ entry: { id: "e1", generationStatus: "completed", type: "effect", title: "file_system.bash" } },
		assistant("a1", "Hello!"),
		assistant("a1", "Hello!"), // a repeated entry id is ignored
		{ export: FINISHED },
	]));
	const { events, message } = await collect(stream(VISION, context([HI])));
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(message.content, [{ type: "thinking", thinking: "Thinking about it." }, { type: "text", text: "Hello!" }]);
	assert.deepEqual(events.map((event) => event.type), [
		"start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_end", "done",
	]);
	assert.equal(message.usage.input, 200);
	assert.equal(message.usage.cacheRead, 1000);
	assert.equal(message.usage.output, 80);
	assert.equal(message.usage.totalTokens, 1280);
	assert.equal(message.provider, "mistral-vibe");
});

test("argv and env pin the prompt, model, thinking level, approval policy and tool permissions", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const runs: Run[] = [];
	const { realEnv, fillGap } = authEnvRecord();
	process.env.LH_TEST_INJECTED = "secret";
	fillGap.add("LH_TEST_INJECTED");
	realEnv.delete("LH_TEST_INJECTED");
	process.env.VIBE_ENABLED_TOOLS = '["bash"]';
	t.after(() => { delete process.env.LH_TEST_INJECTED; fillGap.delete("LH_TEST_INJECTED"); delete process.env.VIBE_ENABLED_TOOLS; });

	const stream = createMistralVibeStreamFunction(fakeRunner([assistant("a1", "ok"), { export: FINISHED }], record, runs));
	await collect(stream(VISION, context([HI], [ASK], "Teach well."), { reasoning: "medium" }));

	const seen = JSON.parse(readFileSync(record, "utf8")) as { args: string[]; env: Record<string, string>; prompt: string; systemPrompt: string };
	assert.equal(seen.prompt, "hi");
	assert.equal(seen.systemPrompt, "Teach well.");
	const value = (name: string) => seen.args[seen.args.indexOf(name) + 1];
	assert.equal(value("--output"), "streaming");
	assert.equal(value("--model"), "mistral-large-4-0");
	assert.equal(value("--thinking"), "medium");
	assert.equal(value("--approval-policy"), "ask");
	assert.equal(value("--agent"), "default");
	assert.ok(!seen.args.includes("--auto-approve"));
	assert.equal(seen.env.LH_TEST_INJECTED, undefined, "LearnHarness-injected credentials never reach the CLI");
	assert.equal(seen.env.VIBE_ENABLED_TOOLS, undefined, "an inherited tool filter must not hide the bridge");
	assert.equal(seen.env.VIBE_INCLUDE_PROJECT_CONTEXT, "false");
	assert.equal(seen.env.VIBE_ENABLE_CONNECTORS, "false");
	const tools = JSON.parse(seen.env.VIBE_TOOLS!) as Record<string, { permission: string }>;
	assert.equal(tools.learnharness_ask_learner?.permission, "always");
	assert.equal(tools.bash?.permission, "never");
	assert.equal(tools.web_fetch?.permission, "never");
	assert.equal(tools.learnharness_view_image, undefined, "no view_image without images");
	const [server] = JSON.parse(seen.env.VIBE_MCP_SERVERS!) as Array<{ name: string; url: string; headers: { Authorization: string }; tool_timeout_sec: number }>;
	assert.equal(server!.name, "learnharness");
	assert.match(server!.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
	assert.match(server!.headers.Authorization, /^Bearer [0-9a-f]{64}$/);
	assert.equal(server!.tool_timeout_sec, 1800);
	// Temp directories are gone after the run.
	await sleep(100);
	assert.ok(!existsSync(runs[0]!.cwd));
});

test("a bridge call ends the response with that tool call; its result resumes the same process", async () => {
	const runs: Run[] = [];
	const stream = createMistralVibeStreamFunction(fakeRunner([
		assistant("a1", "Let me ask."),
		{ call: { name: "ask_learner", arguments: { question: "Ready?" } } },
		{ export: FINISHED },
	], undefined, runs));
	const options = { sessionId: "vibe-session" };
	const first = await collect(stream(VISION, context([HI], [ASK]), options));
	assert.equal(first.message.stopReason, "toolUse");
	const call = first.message.content.find((block) => block.type === "toolCall");
	assert.ok(call && call.type === "toolCall");
	assert.equal(call.name, "ask_learner");
	assert.deepEqual(call.arguments, { question: "Ready?" });
	assert.match(call.id, /^vibe_/);

	const result: ToolResultMessage = { role: "toolResult", toolCallId: call.id, toolName: "ask_learner", content: [{ type: "text", text: "Yes!" }], isError: false, timestamp: 0 };
	const second = await collect(stream(VISION, context([HI, first.message, result], [ASK]), options));
	assert.equal(second.message.stopReason, "stop");
	assert.deepEqual(second.message.content, [{ type: "text", text: "result: Yes!" }]);
	assert.equal(runs.length, 1, "continued the held process instead of replaying");
});

test("schema-invalid arguments go back to the model and are never admitted", async () => {
	const stream = createMistralVibeStreamFunction(fakeRunner([
		{ call: { name: "ask_learner", arguments: { wrong: 1 } } },
		{ export: FINISHED },
	]));
	const { message } = await collect(stream(VISION, context([HI], [ASK]), { sessionId: "s" }));
	assert.equal(message.stopReason, "stop");
	assert.ok(!message.content.some((block) => block.type === "toolCall"));
	const text = message.content.find((block) => block.type === "text");
	assert.ok(text && text.type === "text" && text.text.startsWith("error: Validation failed"));
});

test("learner images become view_image markers that the adapter answers itself", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const image = { type: "image" as const, data: Buffer.from("png").toString("base64"), mimeType: "image/png" };
	const withImage: Message = { role: "user", content: [{ type: "text", text: "What is this?" }, image], timestamp: 0 };
	const stream = createMistralVibeStreamFunction(fakeRunner([
		{ listTools: true },
		{ call: { name: "view_image", arguments: { id: 1 } } },
		{ call: { name: "view_image", arguments: { id: 2 } } },
		{ export: FINISHED },
	], record));
	const { message } = await collect(stream(VISION, context([withImage], [ASK]), { sessionId: "s" }));
	const seen = JSON.parse(readFileSync(record, "utf8")) as { prompt: string; env: Record<string, string> };
	assert.equal(seen.prompt, "What is this?\n[image 1 — call view_image with id 1 to see it]");
	assert.equal((JSON.parse(seen.env.VIBE_TOOLS!) as Record<string, { permission: string }>).learnharness_view_image?.permission, "always");
	assert.deepEqual(message.content.map((block) => block.type === "text" ? block.text : block.type), [
		"ask_learner,view_image",
		"result: <image image/png>",
		"error: No image 2. This conversation has 1 image(s), numbered from 1.",
	]);
	assert.equal(message.stopReason, "stop", "view_image never surfaces as a tool call");
});

test("a text-only model gets an omission note instead of a view_image marker", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const withImage: Message = { role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }], timestamp: 0 };
	const stream = createMistralVibeStreamFunction(fakeRunner([{ listTools: true }, { export: FINISHED }], record));
	const { message } = await collect(stream(TEXT_ONLY, context([withImage], [ASK])));
	const seen = JSON.parse(readFileSync(record, "utf8")) as { prompt: string };
	assert.equal(seen.prompt, "[image omitted: this model can't view images]");
	assert.deepEqual(message.content, [{ type: "text", text: "ask_learner" }]);
});

test("export outcomes and exits: limits stop with length, failures report the export error or exit code", async () => {
	const limit = await collect(createMistralVibeStreamFunction(fakeRunner([
		assistant("a1", "partial"), { export: { ...FINISHED, outcome: "turn_limit" } }, { exit: 3 },
	]))(VISION, context([HI])));
	assert.equal(limit.message.stopReason, "length");

	const failed = await collect(createMistralVibeStreamFunction(fakeRunner([
		{ export: { ...FINISHED, outcome: "error", error: { message: "Unauthorized: sign in to Mistral Vibe" } } }, { exit: 1 },
	]))(VISION, context([HI])));
	assert.equal(failed.message.stopReason, "error");
	assert.equal(failed.message.errorMessage, "Unauthorized: sign in to Mistral Vibe");

	const crashed = await collect(createMistralVibeStreamFunction(fakeRunner([{ stderr: "boom" }, { exit: 2 }]))(VISION, context([HI])));
	assert.equal(crashed.message.errorMessage, "vibe CLI exited with code 2");
});

test("malformed stream output fails the response", async () => {
	const runner: RunVibe = (args, options) => spawn(process.execPath, ["-e", "console.log('not json'); setTimeout(() => {}, 5000)"], { cwd: options.cwd, env: options.env, stdio: "pipe" });
	const { message } = await collect(createMistralVibeStreamFunction(runner)(VISION, context([HI])));
	assert.equal(message.errorMessage, "vibe CLI emitted malformed stream output");
});

test("abort kills the child and ends with aborted", async () => {
	const controller = new AbortController();
	const stream = createMistralVibeStreamFunction(fakeRunner([assistant("a1", "working"), { hang: true }]))(VISION, context([HI]), { signal: controller.signal });
	setTimeout(() => controller.abort(), 300);
	const { message } = await collect(stream);
	assert.equal(message.stopReason, "aborted");
});

test("a missing CLI and a launch refusal report their own messages", async () => {
	const missing = await collect(createMistralVibeStreamFunction(() => null)(VISION, context([HI])));
	assert.equal(missing.message.errorMessage, MistralVibeError.CliNotFound);
	const outdated = await collect(createMistralVibeStreamFunction(() => { throw new VibeLaunchError("Mistral Vibe 3.0.0 requires an update."); })(VISION, context([HI])));
	assert.equal(outdated.message.errorMessage, "Mistral Vibe 3.0.0 requires an update.");
});

test("model fixtures carry catalog capabilities", () => {
	const levels = (model: Model<Api>) => model.thinkingLevelMap;
	assert.deepEqual(VISION.input, ["text", "image"]);
	assert.deepEqual(TEXT_ONLY.input, ["text"]);
	assert.equal(levels(VISION)?.off, null);
	assert.equal(levels(TEXT_ONLY)?.max, "max");
});
