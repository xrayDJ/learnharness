import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "../src/agent/models.ts";
import type { SessionMemory } from "../src/core/session-evidence.ts";

// Isolate app-module initialization from local credentials and saved sessions.
const scratch = mkdtempSync(path.join(tmpdir(), "lh-vibe-session-memory-tools-"));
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
	rmSync(scratch, { recursive: true, force: true });
});

const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");

test("Mistral Vibe teacher builtins include learner-image and session-memory tools together", () => {
	const faux = createFauxCore({ provider: "mistral-vibe", models: [{ id: "mistral-large-4-0" }] });
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const messages: AgentMessage[] = [{
		role: "user",
		content: [{ type: "image", data: Buffer.from("red pixels").toString("base64"), mimeType: "image/png" }],
		timestamp: 0,
	}];
	const sessionMemory: SessionMemory = {
		query: async () => { throw new Error("query_sessions must not execute during agent construction"); },
		grep: async () => { throw new Error("grep_sessions must not execute during agent construction"); },
	};
	const agent = createTeacherAgent(undefined, {
		engine,
		chatId: "chat_vibe_session_memory_tools",
		messages,
		sessionMemory,
	});
	const names = agent.state.tools.map(tool => tool.name);
	for (const name of ["view_learner_image", "query_sessions", "grep_sessions"] as const) {
		assert.ok(names.includes(name), `missing ${name}; builtin tools: ${names.join(", ")}`);
	}
});
