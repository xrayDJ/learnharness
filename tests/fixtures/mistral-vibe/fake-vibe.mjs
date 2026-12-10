#!/usr/bin/env node
/**
 * Stand-in for `vibe -p --output streaming`. FAKE_VIBE_SCENARIO is a JSON array of steps:
 *   { "entry": {...} }                      print one NDJSON entry
 *   { "call": { "name", "arguments" } }     call the LearnHarness bridge from VIBE_MCP_SERVERS
 *                                           and print the result text as an assistant entry
 *   { "listTools": true }                   print the bridge's tool names as an assistant entry
 *   { "export": {...} }                     write export.json into --output-dir at exit
 *   { "stderr": "..." }                     write to stderr
 *   { "hang": true }                        wait until killed
 *   { "exit": 3 }                           exit code (default 0)
 * FAKE_VIBE_RECORD, when set, receives argv, cwd, the VIBE_* env and the prompt files.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };

if (args[0] === "--version") {
	process.stdout.write(`${process.env.FAKE_VIBE_VERSION ?? "vibe 3.2.2"}\n`);
	process.exit(0);
}

const scenario = JSON.parse(process.env.FAKE_VIBE_SCENARIO ?? "[]");
const outputDir = flag("--output-dir");

if (process.env.FAKE_VIBE_RECORD) {
	writeFileSync(process.env.FAKE_VIBE_RECORD, JSON.stringify({
		args,
		cwd: process.cwd(),
		env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("VIBE_") || name === "LH_TEST_INJECTED")),
		prompt: readFileSync(flag("--prompt-file"), "utf8"),
		systemPrompt: readFileSync(flag("--system-prompt-file"), "utf8"),
	}));
}

// Like Vibe, every step opens its own MCP session (listing and calling are separate).
const clients = [];
async function bridge() {
	const [server] = JSON.parse(process.env.VIBE_MCP_SERVERS);
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } });
	const client = new Client({ name: "fake-vibe", version: "0" });
	await client.connect(transport);
	clients.push(client);
	return client;
}

let counter = 0;
const print = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);
const say = (text) => print({ id: `fake-${++counter}`, generationStatus: "completed", type: "message", role: "assistant", content: [{ type: "text", text }] });

let exportBody = null;
let exitCode = 0;
for (const step of scenario) {
	if (step.entry) print(step.entry);
	if (step.stderr) process.stderr.write(step.stderr);
	if (step.listTools) say((await (await bridge()).listTools()).tools.map((tool) => tool.name).join(","));
	if (step.call) {
		const result = await (await bridge()).callTool({ name: step.call.name, arguments: step.call.arguments ?? {} }, undefined, { timeout: 60_000 });
		const parts = result.content.map((part) => part.type === "text" ? part.text : `<${part.type} ${part.mimeType}>`);
		say(`${result.isError ? "error" : "result"}: ${parts.join(" ")}`);
	}
	if (step.export) exportBody = step.export;
	if (step.exit !== undefined) exitCode = step.exit;
	if (step.hang) await new Promise(() => { setInterval(() => {}, 1000); });
}
if (exportBody && outputDir) {
	mkdirSync(outputDir, { recursive: true });
	writeFileSync(join(outputDir, "export.json"), JSON.stringify(exportBody));
}
await Promise.all(clients.map((client) => client.close()));
process.exit(exitCode);
