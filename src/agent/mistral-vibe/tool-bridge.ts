import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { ImageContent, JsonObject, TextContent, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
	type CallToolResult,
	type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";

import { VIBE_BRIDGE_SERVER_NAME, VIEW_IMAGE_TOOL } from "./constants.ts";

const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;

/** Seconds Vibe's MCP client waits on one bridge call; it outlasts the live-process idle timeout.
 * Question tools answer at once (the learner's answer comes in a later request), so this is a
 * ceiling, not a wait. Vibe still cancels any call it makes from a `run_typescript` program (how
 * it reaches every MCP tool) after its own fixed 60 s program budget. */
export const VIBE_MCP_TOOL_TIMEOUT_SECONDS = 30 * 60;

export type PendingToolCall = { id: string; name: string; arguments: JsonObject };

type BridgeCallbacks = { onCall(): void; onError(error: Error): void; onCancel?(call: PendingToolCall): void };

export type VibeToolBridge = {
	/** The `VIBE_MCP_SERVERS` value: this bridge only, token in its Authorization header. */
	mcpServersEnv: string;
	/** Names Vibe uses for this bridge's tools in its `tools` permission table. */
	permissionNames: string[];
	getPendingToolCalls(): PendingToolCall[];
	resolveToolCall(call: PendingToolCall, result: ToolResultMessage): void;
	close(): Promise<void>;
};

const VIEW_IMAGE_DEFINITION: McpTool = {
	name: VIEW_IMAGE_TOOL,
	description: "Shows you an image from this conversation. Images appear in the text as \"[image N — call view_image with id N to see it]\".",
	inputSchema: { type: "object", properties: { id: { type: "integer", minimum: 1, description: "The image number N." } }, required: ["id"] },
};

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	return block.type === "text" ? { type: "text", text: block.text } : { type: "image", data: block.data, mimeType: block.mimeType };
}

function toolError(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

function viewImage(images: readonly ImageContent[], args: Record<string, unknown> | undefined): CallToolResult {
	const id = args?.id;
	const image = typeof id === "number" && Number.isSafeInteger(id) ? images[id - 1] : undefined;
	if (!image) return toolError(`No image ${JSON.stringify(id)}. This conversation has ${images.length} image(s), numbered from 1.`);
	return { content: [{ type: "image", data: image.data, mimeType: image.mimeType }] };
}

/** Held calls in arrival order; each settles when Pi returns its result. */
class ToolCallQueue {
	private readonly results = new Map<PendingToolCall, (result: CallToolResult) => void>();

	add(call: PendingToolCall, signal: AbortSignal, onCancel?: (call: PendingToolCall) => void): Promise<CallToolResult> {
		return new Promise<CallToolResult>((resolve) => {
			const cancel = () => {
				const settle = this.results.get(call);
				if (!settle) return;
				settle(toolError("MCP request cancelled"));
				onCancel?.(call);
			};
			this.results.set(call, (result) => {
				this.results.delete(call);
				signal.removeEventListener("abort", cancel);
				resolve(result);
			});
			signal.addEventListener("abort", cancel, { once: true });
			if (signal.aborted) cancel();
		});
	}

	resolve(call: PendingToolCall, result: ToolResultMessage): void {
		this.results.get(call)?.({ content: result.content.map(toMcpContent), isError: result.isError });
	}

	list(): PendingToolCall[] {
		return [...this.results.keys()];
	}

	clear(): void {
		for (const settle of this.results.values()) settle(toolError("MCP bridge closed"));
	}
}

// Low-level Server on purpose: pi tools carry JSON Schema that must reach the CLI unchanged.
function createMcpServer(tools: Tool[], images: readonly ImageContent[], queue: ToolCallQueue, callbacks?: BridgeCallbacks): Server {
	const server = new Server({ name: VIBE_BRIDGE_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
	const offered: McpTool[] = tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters as McpTool["inputSchema"] }));
	if (images.length > 0) offered.push(VIEW_IMAGE_DEFINITION);

	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: offered }));

	server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
		const { name, arguments: args } = request.params;
		// Adapter-internal: answered here, never admitted to the agent loop or saved history.
		if (name === VIEW_IMAGE_TOOL && images.length > 0) return viewImage(images, args);
		const tool = tools.find((candidate) => candidate.name === name);
		if (!tool) {
			const error = new McpError(ErrorCode.InvalidParams, "vibe CLI requested an undeclared harness tool");
			callbacks?.onError(error);
			throw error;
		}
		const call: PendingToolCall = { id: `vibe_${randomUUID()}`, name, arguments: (args ?? {}) as JsonObject };
		// Vibe sends no call identity, so admission is the bearer token plus a declared
		// tool with schema-valid arguments. An invalid call goes back to the model to retry.
		try {
			validateToolArguments(tool, { type: "toolCall", ...call });
		} catch (error) {
			return toolError(error instanceof Error ? error.message : "Invalid tool arguments");
		}
		const result = queue.add(call, extra.signal, callbacks?.onCancel);
		callbacks?.onCall();
		return result;
	});

	return server;
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
	if (header === undefined) return false;
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Stateless: Vibe opens a fresh MCP session to list tools and again to call one, and a
 * stateful transport accepts only one initialize. Each request gets its own MCP server
 * over the shared tool set and call queue; a held call keeps its request open.
 */
function createHttpServer(createServer: () => Server, authorization: string): http.Server {
	const expected = Buffer.from(authorization);
	return http.createServer((req, res) => {
		if (!isAuthorized(req.headers.authorization, expected)) {
			res.writeHead(401).end();
			return;
		}
		const server = createServer();
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		res.on("close", () => {
			void transport.close();
			void server.close();
		});
		server.connect(transport)
			.then(() => transport.handleRequest(req, res))
			.catch((error: unknown) => {
				console.error("mistral-vibe tool bridge request failed", error);
				if (!res.headersSent) res.writeHead(500);
				res.end();
			});
	});
}

function listen(server: http.Server): Promise<AddressInfo> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, LOOPBACK_HOST, () => resolve(server.address() as AddressInfo));
	});
}

function closeHttpServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	});
}

export function toMcpServersEnv(port: number, authorization: string): string {
	return JSON.stringify([{
		transport: "streamable-http",
		name: VIBE_BRIDGE_SERVER_NAME,
		url: `http://${LOOPBACK_HOST}:${port}/mcp`,
		headers: { Authorization: authorization },
		tool_timeout_sec: VIBE_MCP_TOOL_TIMEOUT_SECONDS,
	}]);
}

export async function createVibeToolBridge(tools: Tool[], images: readonly ImageContent[], callbacks?: BridgeCallbacks): Promise<VibeToolBridge> {
	const authorization = `Bearer ${randomBytes(TOKEN_BYTES).toString("hex")}`;
	const queue = new ToolCallQueue();
	const httpServer = createHttpServer(() => createMcpServer(tools, images, queue, callbacks), authorization);
	const { port } = await listen(httpServer);

	const names = [...tools.map((tool) => tool.name), ...(images.length > 0 ? [VIEW_IMAGE_TOOL] : [])];
	return {
		mcpServersEnv: toMcpServersEnv(port, authorization),
		permissionNames: names.map((name) => `${VIBE_BRIDGE_SERVER_NAME}_${name}`),
		getPendingToolCalls: () => queue.list(),
		resolveToolCall: (call, result) => queue.resolve(call, result),
		close: async () => {
			queue.clear();
			await closeHttpServer(httpServer);
		},
	};
}
