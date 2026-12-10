#!/usr/bin/env node
/**
 * Stand-in for `vibe-acp` (and, with `--version`, for `vibe`): newline-delimited
 * JSON-RPC on stdio, like Vibe's ACP agent. Answers initialize, session/new,
 * session/set_config_option, _trust/decision and session/prompt; a prompt runs
 * FAKE_VIBE_SCENARIO, a JSON array of steps:
 *   { "say": "text", "id"?: "m1", "split"?: 2 }   agent_message_chunk(s), text split into `split` pieces
 *   { "think": "text", "id"?: "t1" }              agent_thought_chunk
 *   { "call": { "name", "arguments" } }           call the LearnHarness bridge from VIBE_MCP_SERVERS,
 *                                                 then say "result: …" / "error: …"
 *   { "listTools": true }                         say the bridge's tool names
 *   { "permission": "bash" }                      ask the client's permission, then say its answer
 *   { "raw": "text" }                             print a raw stdout line
 *   { "stderr": "..." }                           write to stderr
 *   { "hang": true }                              never answer the prompt
 *   { "exit": 2 }                                 exit at once with that code
 *   { "error": "message" }                        answer the prompt with a JSON-RPC error
 *   { "stop": "max_tokens", "usage"?: {...} }     the prompt result (default end_turn with USAGE)
 * FAKE_VIBE_MODELS lists the model option's values. FAKE_VIBE_RECORD receives the
 * cwd, the VIBE_* env, every request and the turn folder's prompt and agent files.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

if (process.argv[2] === "--version") {
	process.stdout.write(`${process.env.FAKE_VIBE_VERSION ?? "vibe 3.2.2"}\n`);
	process.exit(0);
}

const USAGE = { totalTokens: 1280, inputTokens: 1200, outputTokens: 80, cachedReadTokens: 1000 };
const scenario = JSON.parse(process.env.FAKE_VIBE_SCENARIO ?? "[]");
const models = JSON.parse(process.env.FAKE_VIBE_MODELS ?? '["mistral-large-4-0","zai-glm-5-3"]');
const requests = [];
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const read = (file) => existsSync(file) ? readFileSync(file, "utf8") : null;

function record() {
	if (!process.env.FAKE_VIBE_RECORD) return;
	writeFileSync(process.env.FAKE_VIBE_RECORD, JSON.stringify({
		cwd: process.cwd(),
		env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("VIBE_") || name === "LH_TEST_INJECTED")),
		requests,
		prompt: read(join(process.cwd(), ".vibe", "prompts", "learnharness.md")),
		agent: read(join(process.cwd(), ".vibe", "agents", "learnharness.toml")),
	}));
}

// Like Vibe, every step opens its own MCP session (listing and calling are separate).
const clients = [];
async function bridge() {
	const [server] = JSON.parse(process.env.VIBE_MCP_SERVERS);
	const client = new Client({ name: "fake-vibe-acp", version: "0" });
	await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
	clients.push(client);
	return client;
}

let nextOwnId = 1000;
const answers = new Map();
const askClient = (method, params) => new Promise((resolve) => { const id = nextOwnId++; answers.set(id, resolve); send({ id, method, params }); });
let counter = 0;
const chunk = (sessionUpdate, text, messageId) => send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate, messageId, content: { type: "text", text } } } });
const say = (text, id = `m${++counter}`, split = 1) => {
	const size = Math.max(1, Math.ceil(text.length / split));
	for (let index = 0; index < text.length; index += size) chunk("agent_message_chunk", text.slice(index, index + size), id);
};

async function runPrompt(id) {
	let result = { stopReason: "end_turn", usage: USAGE };
	for (const step of scenario) {
		if (step.say !== undefined) say(step.say, step.id, step.split);
		if (step.think !== undefined) chunk("agent_thought_chunk", step.think, step.id ?? `t${++counter}`);
		if (step.raw !== undefined) process.stdout.write(`${step.raw}\n`);
		if (step.stderr) process.stderr.write(step.stderr);
		if (step.listTools) say((await (await bridge()).listTools()).tools.map((tool) => tool.name).join(","));
		if (step.call) {
			const output = await (await bridge()).callTool({ name: step.call.name, arguments: step.call.arguments ?? {} }, undefined, { timeout: 60_000 });
			const parts = output.content.map((part) => part.type === "text" ? part.text : `<${part.type} ${part.mimeType}>`);
			say(`${output.isError ? "error" : "result"}: ${parts.join(" ")}`);
		}
		if (step.permission) {
			const answer = await askClient("session/request_permission", {
				sessionId: "s1",
				toolCall: { toolCallId: "tc1", title: step.permission },
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "deny", name: "Deny", kind: "reject_once" },
				],
			});
			say(`permission: ${answer.outcome?.optionId ?? answer.outcome?.outcome}`);
		}
		if (step.exit !== undefined) process.exit(step.exit);
		if (step.hang) { setInterval(() => {}, 1000); return; }
		if (step.error) { send({ id, error: { code: -32603, message: step.error } }); return; }
		if (step.stop) result = { stopReason: step.stop, usage: step.usage ?? USAGE };
	}
	await Promise.all(clients.map((client) => client.close()));
	send({ id, result });
}

/** Writes the trust file the way Vibe's TOML writer does. */
function trust(cwd) {
	const file = join(process.env.VIBE_HOME ?? join(process.env.HOME, ".vibe"), "trusted_folders.toml");
	const entries = (read(file) ?? "").match(/^ {4}".*",$/gm) ?? [];
	writeFileSync(file, `trusted = [\n${[...entries, `    ${JSON.stringify(cwd)},`].join("\n")}\n]\nuntrusted = []\n`);
}

createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.method === undefined) { answers.get(message.id)?.(message.result ?? {}); return; }
	requests.push({ method: message.method, params: message.params });
	record();
	const { id, method, params } = message;
	if (method === "session/cancel") return;
	if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });
	if (method === "session/new") {
		if (process.env.FAKE_VIBE_NEW_ERROR) return send({ id, error: { code: -31002, message: process.env.FAKE_VIBE_NEW_ERROR } });
		return send({ id, result: { sessionId: "s1", configOptions: [{ id: "model", type: "select", currentValue: models[0], options: models.map((value) => ({ value, name: value })) }] } });
	}
	if (method === "session/set_config_option") {
		if (params.configId === "model" && !models.includes(params.value)) return send({ id, error: { code: -32602, message: `Unknown model: ${params.value}` } });
		return send({ id, result: { configOptions: [] } });
	}
	if (method === "_trust/decision") {
		// Like Vibe: only a folder holding something it would load can be trusted.
		if (!existsSync(join(params.cwd, ".vibe"))) return send({ id, error: { code: -32602, message: "No workspace trust decision is available" } });
		if (process.env.FAKE_VIBE_TRUST_LOG) appendFileSync(process.env.FAKE_VIBE_TRUST_LOG, `${params.decision} ${params.cwd}\n`);
		trust(params.cwd);
		return send({ id, result: { trust_status: "trusted", details: null } });
	}
	if (method === "session/prompt") { void runPrompt(id); return; }
	send({ id, error: { code: -32601, message: `unknown method ${method}` } });
});
