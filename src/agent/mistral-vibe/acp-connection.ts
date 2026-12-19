import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** The Agent Client Protocol version Vibe 3.2.5 speaks. */
export const ACP_PROTOCOL_VERSION = 1;

/** A JSON-RPC error the agent returned for one request. */
export class AcpRequestError extends Error {
	constructor(readonly method: string, message: string, readonly code: number | undefined) {
		super(message);
		this.name = "AcpRequestError";
	}
}

/** The connection ended (exit, bad output) before the request was answered. */
export class AcpClosedError extends Error {}

type JsonObject = Record<string, unknown>;
type Pending = { method: string; resolve: (value: JsonObject) => void; reject: (error: Error) => void };

export type AcpHandlers = {
	/** `session/update` and other notifications. */
	onNotification(method: string, params: JsonObject): void;
	/** Agent-to-client requests; the result is sent back, a thrown error becomes a JSON-RPC error. */
	onRequest(method: string, params: JsonObject): JsonObject;
	/** Output that is not newline-delimited JSON-RPC: the connection is unusable. */
	onProtocolError(error: Error): void;
};

/**
 * Newline-delimited JSON-RPC 2.0 over the agent's stdio, the ACP framing.
 * Only the client half LearnHarness needs: requests out, notifications and
 * agent requests in.
 */
export class AcpConnection {
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private closedWith: Error | undefined;

	constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly handlers: AcpHandlers) {
		child.stdin.on("error", () => {});
		createInterface({ input: child.stdout }).on("line", (line) => this.handleLine(line));
	}

	request(method: string, params: JsonObject): Promise<JsonObject> {
		if (this.closedWith) return Promise.reject(this.closedWith);
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { method, resolve, reject });
			this.write({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params: JsonObject): void {
		if (!this.closedWith) this.write({ jsonrpc: "2.0", method, params });
	}

	/** Fails every unanswered request; later calls reject at once. */
	close(error: Error): void {
		if (this.closedWith) return;
		this.closedWith = error;
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
	}

	private write(message: JsonObject): void {
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	private handleLine(line: string): void {
		if (this.closedWith || !line.trim()) return;
		let message: JsonObject;
		try {
			const parsed: unknown = JSON.parse(line);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
			message = parsed as JsonObject;
		} catch {
			this.handlers.onProtocolError(new Error("vibe-acp emitted malformed output"));
			return;
		}
		const { id, method } = message;
		if (typeof method === "string") {
			const params = (message.params && typeof message.params === "object" ? message.params : {}) as JsonObject;
			if (id === undefined) this.handlers.onNotification(method, params);
			else this.answer(id, method, params);
			return;
		}
		if (typeof id !== "number") return;
		const pending = this.pending.get(id);
		if (!pending) return;
		this.pending.delete(id);
		const error = message.error as { message?: unknown; code?: unknown } | undefined;
		if (error) {
			pending.reject(new AcpRequestError(pending.method, typeof error.message === "string" ? error.message : `${pending.method} failed`, typeof error.code === "number" ? error.code : undefined));
		} else {
			pending.resolve((message.result && typeof message.result === "object" ? message.result : {}) as JsonObject);
		}
	}

	private answer(id: unknown, method: string, params: JsonObject): void {
		try {
			this.write({ jsonrpc: "2.0", id, result: this.handlers.onRequest(method, params) });
		} catch (error) {
			this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: error instanceof Error ? error.message : "not supported" } });
		}
	}
}

/** Starts an ACP session: `initialize`, then `session/new` in `cwd`. Returns the session id and its config options. */
export async function openAcpSession(connection: AcpConnection, cwd: string): Promise<{ sessionId: string; configOptions: unknown[] }> {
	await connection.request("initialize", {
		protocolVersion: ACP_PROTOCOL_VERSION,
		// No file system or terminal: Vibe's own tools stay on its side, where they are refused.
		clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
	});
	const session = await connection.request("session/new", { cwd, mcpServers: [] });
	if (typeof session.sessionId !== "string") throw new AcpRequestError("session/new", "vibe-acp returned no session id", undefined);
	return { sessionId: session.sessionId, configOptions: Array.isArray(session.configOptions) ? session.configOptions : [] };
}

/** One entry of a select-type config option: its value, the name Vibe shows, its description, and its `_meta`. */
export type ConfigOptionEntry = { value: string; name: string; description: string; meta: Record<string, unknown> };

/** The entries of one select-type config option (`model`, `thinking`, `mode`). */
export function configOptionEntries(configOptions: unknown[], id: string): ConfigOptionEntry[] {
	const option = configOptions.find((candidate) => (candidate as { id?: unknown })?.id === id) as { options?: unknown } | undefined;
	if (!Array.isArray(option?.options)) return [];
	return option.options.flatMap((entry) => {
		const { value, name, description, _meta } = (entry && typeof entry === "object" ? entry : {}) as { value?: unknown; name?: unknown; description?: unknown; _meta?: unknown };
		if (typeof value !== "string") return [];
		return [{
			value,
			name: typeof name === "string" && name.trim() ? name : value,
			description: typeof description === "string" ? description : "",
			meta: _meta && typeof _meta === "object" && !Array.isArray(_meta) ? _meta as Record<string, unknown> : {},
		}];
	});
}
