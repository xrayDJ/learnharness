/**
 * Mistral Vibe stream function (src/agent/mistral-vibe/stream.ts).
 *
 * The runVibe seam spawns tests/fixtures/mistral-vibe/fake-vibe-acp.mjs, which speaks
 * ACP on stdio, streams scripted chunks and calls the real MCP bridge through
 * VIBE_MCP_SERVERS, so the session setup, env, turn folder, deltas, permission
 * requests, prompt result, exit and kill run end to end.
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

const DATA_DIR = mkdtempSync(join(tmpdir(), "vibe-stream-data-"));
process.env.LH_DATA_DIR = DATA_DIR;
test.after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const { toListedVibeModel, toVibeModel } = await import("../src/agent/mistral-vibe/catalog.ts");
const { createMistralVibeStreamFunction } = await import("../src/agent/mistral-vibe/stream.ts");
const { VibeLaunchError } = await import("../src/agent/mistral-vibe/launch.ts");
const { MistralVibeError } = await import("../src/agent/mistral-vibe/constants.ts");
const { vibeTurnsDir } = await import("../src/agent/mistral-vibe/turn-dir.ts");
const { toVibeAffinityId } = await import("../src/agent/mistral-vibe/cli-config.ts");
const { vibePatchDir, VIBE_PATCH_SOURCE } = await import("../src/agent/mistral-vibe/patch.ts");
const { authEnvRecord } = await import("../src/core/auth-env.ts");
type RunVibe = import("../src/agent/mistral-vibe/launch.ts").RunVibe;

const FAKE_ACP = fileURLToPath(new URL("./fixtures/mistral-vibe/fake-vibe-acp.mjs", import.meta.url));

const VISION = toVibeModel({ id: "mistral-large-4-0", label: "Mistral Large 4", provider: null, max_context_length: 1_048_576, parameters: { reasoning: ["low", "medium", "high"] }, capabilities: { completion_chat: true, function_calling: true, vision: true } })!;
const TEXT_ONLY = toVibeModel({ id: "zai-glm-5-3", label: "GLM 5.3", provider: null, max_context_length: 1_048_576, parameters: { reasoning: ["low", "high", "max"] }, capabilities: { vision: false } })!;

const ASK: Tool = { name: "ask_learner", description: "Ask the learner", parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } };
const HI: Message = { role: "user", content: "hi", timestamp: 0 };

type Run = { env: NodeJS.ProcessEnv; cwd: string };
type Record = { cwd: string; env: { [name: string]: string }; requests: { method: string; params: { [key: string]: unknown } }[]; prompt: string | null; cwdEntries: string[] };

function fakeRunner(scenario: unknown[], record?: string, runs: Run[] = [], models: unknown[] = []): RunVibe {
	return (options) => {
		runs.push({ env: options.env, cwd: options.cwd });
		return spawn(process.execPath, [FAKE_ACP], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_VIBE_SCENARIO: JSON.stringify(scenario), ...(record ? { FAKE_VIBE_RECORD: record } : {}), ...(models.length ? { FAKE_VIBE_MODELS: JSON.stringify(models) } : {}) },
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

const readRecord = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record;
const textOf = (message: AssistantMessage) => message.content.map((block) => block.type === "text" ? block.text : block.type);

test("a reply streams reasoning and text as deltas, split into blocks by message id, with usage from the prompt result", async () => {
	const stream = createMistralVibeStreamFunction(fakeRunner([
		{ think: "Thinking about it.", id: "t1" },
		{ say: "Hello there!", id: "m1", split: 3 },
		{ say: "Second block.", id: "m2" },
	]));
	const { events, message } = await collect(stream(VISION, context([HI])));
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(message.content, [
		{ type: "thinking", thinking: "Thinking about it." },
		{ type: "text", text: "Hello there!" },
		{ type: "text", text: "Second block." },
	]);
	assert.deepEqual(events.map((event) => event.type), [
		"start", "thinking_start", "thinking_delta", "thinking_end",
		"text_start", "text_delta", "text_delta", "text_delta", "text_end",
		"text_start", "text_delta", "text_end", "done",
	]);
	assert.equal(message.usage.input, 200);
	assert.equal(message.usage.cacheRead, 1000);
	assert.equal(message.usage.output, 80);
	assert.equal(message.usage.totalTokens, 1280);
	assert.equal(message.provider, "mistral-vibe");
});

test("the session runs patched, in an empty turn folder, with the tutor's prompt file, model, thinking, ask mode and tool permissions", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const runs: Run[] = [];
	const { realEnv, fillGap } = authEnvRecord();
	process.env.LH_TEST_INJECTED = "secret";
	fillGap.add("LH_TEST_INJECTED");
	realEnv.delete("LH_TEST_INJECTED");
	process.env.VIBE_ENABLED_TOOLS = '["bash"]';
	process.env.VIBE_DEFAULT_AGENT = "plan";
	process.env.PYTHONPATH = "/somewhere/else";
	t.after(() => { delete process.env.LH_TEST_INJECTED; fillGap.delete("LH_TEST_INJECTED"); delete process.env.VIBE_ENABLED_TOOLS; delete process.env.VIBE_DEFAULT_AGENT; delete process.env.PYTHONPATH; });

	const stream = createMistralVibeStreamFunction(fakeRunner([{ say: "ok" }], record, runs));
	await collect(stream(VISION, context([HI], [ASK], "Teach well."), { reasoning: "medium" }));

	const seen = readRecord(record);
	assert.equal(seen.cwd, runs[0]!.cwd);
	assert.ok(seen.cwd.startsWith(vibeTurnsDir()), "each turn runs in its own folder");
	assert.deepEqual(seen.cwdEntries, [], "Vibe's working folder is empty");
	assert.equal(seen.prompt, "Teach well.", "the patch reads the tutor's prompt from the named file");
	assert.equal(seen.env.LH_VIBE_TOOLS_ONLY, "1");
	assert.equal(seen.env.VIBE_TEST_DISABLE_AUTO_TITLE, "1", "no hidden title call per turn");
	assert.equal(seen.env.LH_VIBE_AFFINITY_ID, undefined, "no chat: Vibe keeps its own cache routing");
	assert.equal(seen.env.PYTHONPATH, vibePatchDir(), "only the patch is on Vibe's PYTHONPATH");
	assert.equal(readFileSync(join(vibePatchDir(), "sitecustomize.py"), "utf8"), VIBE_PATCH_SOURCE);
	assert.deepEqual(JSON.parse(seen.env.VIBE_DISABLED_TOOLS!), ["todo", "unified_harness_scratchpad", "cron", "compact_context", "get_goal", "create_goal", "update_goal"]);
	assert.deepEqual(seen.requests.map((request) => request.method), [
		"initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/set_config_option", "session/prompt",
	]);
	assert.equal(seen.requests[1]!.params.cwd, seen.cwd);
	assert.deepEqual(seen.requests.slice(2, 5).map((request) => [request.params.configId, request.params.value]), [["model", "mistral-large-4-0"], ["thinking", "medium"], ["mode", "ask"]]);
	assert.deepEqual(seen.requests[5]!.params.prompt, [{ type: "text", text: "hi" }]);

	assert.equal(seen.env.LH_TEST_INJECTED, undefined, "LearnHarness-injected credentials never reach the CLI");
	assert.equal(seen.env.VIBE_ENABLED_TOOLS, undefined, "an inherited tool filter must not hide the bridge");
	assert.equal(seen.env.VIBE_DEFAULT_AGENT, undefined, "an inherited agent must not replace the tutor's prompt");
	assert.equal(seen.env.VIBE_INCLUDE_PROJECT_CONTEXT, "false");
	assert.equal(seen.env.VIBE_ENABLE_CONNECTORS, "false");
	const tools = JSON.parse(seen.env.VIBE_TOOLS!) as { [name: string]: { permission: string } };
	assert.equal(tools.learnharness_ask_learner?.permission, "always");
	assert.equal(tools.bash?.permission, "never");
	const [server] = JSON.parse(seen.env.VIBE_MCP_SERVERS!) as Array<{ name: string; url: string; headers: { Authorization: string }; tool_timeout_sec: number }>;
	assert.equal(server!.name, "learnharness");
	assert.match(server!.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
	assert.match(server!.headers.Authorization, /^Bearer [0-9a-f]{64}$/);
	assert.equal(server!.tool_timeout_sec, 1800);
	await sleep(100);
	assert.ok(!existsSync(runs[0]!.cwd) && !existsSync(seen.env.LH_VIBE_SYSTEM_PROMPT_FILE!), "the turn folder and prompt are removed after the run");
});

test("a research turn offers Vibe's own web search in place of LearnHarness's; every other turn refuses it", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const search: Tool = { name: "web_search", description: "Search the web", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } };
	const fetchPage: Tool = { name: "web_fetch", description: "Fetch a page", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } };
	const run = async (tools: Tool[]) => {
		const { message } = await collect(createMistralVibeStreamFunction(fakeRunner([{ listTools: true }], record))(VISION, context([HI], tools)));
		const table = JSON.parse(readRecord(record).env.VIBE_TOOLS!) as { [name: string]: { permission: string; source?: string } };
		return { offered: textOf(message).join(",").split(","), table };
	};
	const research = await run([search, fetchPage]);
	assert.deepEqual(research.offered, ["web_fetch"], "LearnHarness's web search, which needs a search API key, stays out of the bridge");
	assert.equal(research.table.web_search?.permission, "always", "Vibe's own web search runs in its place");
	assert.equal(research.table.learnharness_web_search, undefined);
	assert.equal(research.table.learnharness_web_fetch?.permission, "always");
	assert.deepEqual(research.table.web_fetch, { permission: "never", source: "off" }, "Vibe's own web fetch is removed, so it cannot clash with the researcher's");
	const plain = await run([fetchPage, ASK]);
	assert.deepEqual(plain.offered.sort(), ["ask_learner", "web_fetch"]);
	assert.equal(plain.table.web_search?.permission, "never", "any other turn refuses Vibe's web search like every built-in");
});

test("a bridge call ends the response with that tool call; its result resumes the same session", async () => {
	const runs: Run[] = [];
	const stream = createMistralVibeStreamFunction(fakeRunner([
		{ say: "Let me ask." },
		{ call: { name: "ask_learner", arguments: { question: "Ready?" } } },
	], undefined, runs));
	const options = { sessionId: "vibe-session" };
	const first = await collect(stream(VISION, context([HI], [ASK]), options));
	assert.equal(first.message.stopReason, "toolUse");
	assert.deepEqual(textOf(first.message), ["Let me ask.", "toolCall"]);
	const call = first.message.content.find((block) => block.type === "toolCall");
	assert.ok(call && call.type === "toolCall");
	assert.equal(call.name, "ask_learner");
	assert.deepEqual(call.arguments, { question: "Ready?" });
	assert.match(call.id, /^vibe_/);

	const result: ToolResultMessage = { role: "toolResult", toolCallId: call.id, toolName: "ask_learner", content: [{ type: "text", text: "Yes!" }], isError: false, timestamp: 0 };
	const second = await collect(stream(VISION, context([HI, first.message, result], [ASK]), options));
	assert.equal(second.message.stopReason, "stop");
	assert.deepEqual(second.message.content, [{ type: "text", text: "result: Yes!" }]);
	assert.equal(runs.length, 1, "continued the held session instead of replaying");
});

test("schema-invalid arguments go back to the model and are never admitted", async () => {
	const stream = createMistralVibeStreamFunction(fakeRunner([{ call: { name: "ask_learner", arguments: { wrong: 1 } } }]));
	const { message } = await collect(stream(VISION, context([HI], [ASK]), { sessionId: "s" }));
	assert.equal(message.stopReason, "stop");
	assert.ok(!message.content.some((block) => block.type === "toolCall"));
	const text = message.content.find((block) => block.type === "text");
	assert.ok(text && text.type === "text" && text.text.startsWith("error: Validation failed"));
});

test("every image in the replayed history goes inline at its place; the bridge offers only LearnHarness's tools", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const older = { type: "image" as const, data: Buffer.from("old").toString("base64"), mimeType: "image/png" };
	const newest = { type: "image" as const, data: Buffer.from("new").toString("base64"), mimeType: "image/jpeg" };
	const messages: Message[] = [
		{ role: "user", content: [{ type: "text", text: "What is this?" }, older], timestamp: 0 },
		{ role: "assistant", content: [{ type: "text", text: "A cat." }], api: "x", provider: "x", model: "x", usage: VISION_USAGE(), stopReason: "stop", timestamp: 0 },
		{ role: "user", content: [{ type: "text", text: "And this?" }, newest], timestamp: 0 },
	];
	const stream = createMistralVibeStreamFunction(fakeRunner([{ listTools: true }], record));
	const { message } = await collect(stream(VISION, context(messages, [ASK]), { sessionId: "s" }));
	const seen = readRecord(record);
	assert.deepEqual(seen.requests.find((request) => request.method === "session/prompt")!.params.prompt, [
		{ type: "text", text: "[user]\nWhat is this?" },
		{ type: "image", mimeType: "image/png", data: older.data },
		{ type: "text", text: "\n\n[assistant]\nA cat.\n\n[user]\nAnd this?" },
		{ type: "image", mimeType: "image/jpeg", data: newest.data },
	]);
	assert.deepEqual(Object.keys(JSON.parse(seen.env.VIBE_TOOLS!) as object).filter((name) => name.startsWith("learnharness_")), ["learnharness_ask_learner"]);
	assert.deepEqual(textOf(message), ["ask_learner"]);
	assert.equal(seen.env.LH_VIBE_AFFINITY_ID, toVibeAffinityId("s"), "the chat's cache routing, a one-way hash of its id");
	assert.match(seen.env.LH_VIBE_AFFINITY_ID!, /^[0-9a-f]{32}$/);
});

test("a lone message's images go inline and a text-only model gets an omission note instead", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
	const withImage: Message = { role: "user", content: [{ type: "text", text: "Look" }, image], timestamp: 0 };
	await collect(createMistralVibeStreamFunction(fakeRunner([{ listTools: true }], record))(VISION, context([withImage], [ASK])));
	assert.deepEqual(readRecord(record).requests.find((request) => request.method === "session/prompt")!.params.prompt, [
		{ type: "text", text: "Look" },
		{ type: "image", mimeType: "image/png", data: "AA==" },
	]);
	const { message } = await collect(createMistralVibeStreamFunction(fakeRunner([{ listTools: true }], record))(TEXT_ONLY, context([withImage], [ASK])));
	assert.deepEqual(readRecord(record).requests.find((request) => request.method === "session/prompt")!.params.prompt, [
		{ type: "text", text: "Look\n[image omitted: this model can't view images]" },
	]);
	assert.deepEqual(message.content, [{ type: "text", text: "ask_learner" }]);
});

test("every permission Vibe asks for is refused", async () => {
	const { message } = await collect(createMistralVibeStreamFunction(fakeRunner([{ permission: "bash" }]))(VISION, context([HI])));
	assert.deepEqual(textOf(message), ["permission: deny"]);
});

test("stop reasons and failures: limits stop with length, errors and exits report their message", async () => {
	const run = (scenario: unknown[]) => collect(createMistralVibeStreamFunction(fakeRunner(scenario))(VISION, context([HI])));
	assert.equal((await run([{ say: "partial" }, { stop: "max_tokens" }])).message.stopReason, "length");
	assert.equal((await run([{ stop: "max_turn_requests" }])).message.stopReason, "length");
	const refused = await run([{ stop: "refusal" }]);
	assert.equal(refused.message.stopReason, "error");
	assert.equal(refused.message.errorMessage, "Mistral Vibe stopped: refusal");
	const failed = await run([{ error: "Unauthorized: sign in to Mistral Vibe" }]);
	assert.equal(failed.message.errorMessage, "Unauthorized: sign in to Mistral Vibe");
	const crashed = await run([{ stderr: "boom" }, { exit: 2 }]);
	assert.equal(crashed.message.errorMessage, "vibe-acp exited with code 2");
	const malformed = await run([{ raw: "not json" }, { hang: true }]);
	assert.equal(malformed.message.errorMessage, "vibe-acp emitted malformed output");
});

test("a model Vibe refuses fails the response with Vibe's message", async () => {
	const unknown = toVibeModel({ id: "mistral-medium-latest", label: "Medium", provider: null, max_context_length: 1000, parameters: { reasoning: [] }, capabilities: {} })!;
	const { message } = await collect(createMistralVibeStreamFunction(fakeRunner([{ say: "never" }]))(unknown, context([HI])));
	assert.equal(message.errorMessage, "Unknown model: mistral-medium-latest");
});

test("a model Vibe lists but the cache lacks runs on its alias: its images pass through and its thinking level is sent", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const glm = toListedVibeModel({ alias: "glm-5-4", name: "glm-5-4", modelName: "zai-glm-5-4", thinkingLevels: ["low", "high", "max"] });
	const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
	const withImage: Message = { role: "user", content: [{ type: "text", text: "Look" }, image], timestamp: 0 };
	const { message } = await collect(createMistralVibeStreamFunction(fakeRunner([{ say: "ok" }], record, [], [{ alias: "glm-5-4" }]))(glm, context([withImage]), { reasoning: "max" }));
	assert.deepEqual(textOf(message), ["ok"]);
	const requests = readRecord(record).requests;
	assert.deepEqual(requests.filter((request) => request.method === "session/set_config_option").map((request) => [request.params.configId, request.params.value]), [["model", "glm-5-4"], ["thinking", "max"], ["mode", "ask"]]);
	assert.deepEqual(requests.find((request) => request.method === "session/prompt")!.params.prompt, [
		{ type: "text", text: "Look" },
		{ type: "image", mimeType: "image/png", data: "AA==" },
	]);
});

test("abort cancels the session, kills the agent and ends with aborted", async (t) => {
	const dir = scratch(t);
	const record = join(dir, "record.json");
	const controller = new AbortController();
	const stream = createMistralVibeStreamFunction(fakeRunner([{ say: "working" }, { hang: true }], record))(VISION, context([HI]), { signal: controller.signal });
	setTimeout(() => controller.abort(), 300);
	const { message } = await collect(stream);
	assert.equal(message.stopReason, "aborted");
});

test("a missing CLI, a launch refusal and a patch refusal report their own messages", async () => {
	const missing = await collect(createMistralVibeStreamFunction(() => null)(VISION, context([HI])));
	assert.equal(missing.message.errorMessage, MistralVibeError.CliNotFound);
	const outdated = await collect(createMistralVibeStreamFunction(() => { throw new VibeLaunchError("Mistral Vibe 3.0.0 requires an update."); })(VISION, context([HI])));
	assert.equal(outdated.message.errorMessage, "Mistral Vibe 3.0.0 requires an update.");
	const refused = await collect(createMistralVibeStreamFunction(fakeRunner([{ stderr: "LearnHarness Vibe patch: Vibe's core has no HarnessSession.create/restore" }, { exit: 78 }]))(VISION, context([HI])));
	assert.equal(refused.message.errorMessage, "Mistral Vibe could not be prepared for LearnHarness: Vibe's core has no HarnessSession.create/restore.");
});

test("model fixtures carry catalog capabilities", () => {
	const levels = (model: Model<Api>) => model.thinkingLevelMap;
	assert.deepEqual(VISION.input, ["text", "image"]);
	assert.deepEqual(TEXT_ONLY.input, ["text"]);
	assert.equal(levels(VISION)?.off, null);
	assert.equal(levels(TEXT_ONLY)?.max, "max");
});

function VISION_USAGE(): AssistantMessage["usage"] {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

test("a revoked dispatch aborts the turn before vibe-acp is launched", async () => {
	const runs: Run[] = [];
	const streamFn = createMistralVibeStreamFunction(fakeRunner([{ say: "ok" }], undefined, runs));
	let current = true;
	const check = () => { if (!current) throw new DOMException("Registration revoked", "AbortError"); };
	// Revoked on the next host turn: after the entry check, before the launch.
	const { message } = await collect(streamFn(VISION, context([HI]), { assertDispatch: () => { check(); queueMicrotask(() => { current = false; }); } }));
	assert.equal(message.stopReason, "aborted");
	const revokedAtEntry = await collect(streamFn(VISION, context([HI]), { assertDispatch: check }));
	assert.equal(revokedAtEntry.message.stopReason, "aborted");
	assert.equal(runs.length, 0, "vibe-acp must not be launched after revocation");
});
