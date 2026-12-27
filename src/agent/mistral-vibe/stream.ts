import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type StreamFunction,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

import { offerWorkerContinuation } from "../worker-request-admission.ts";
import { addLiveProcess, getLiveProcess, removeLiveProcess, type LiveProcess } from "../claude-code/live-processes.ts";
import { configurationForReuse, conversationForReuse } from "../claude-code/reuse-context.ts";
import { AcpClosedError, AcpConnection, AcpRequestError, openAcpSession } from "./acp-connection.ts";
import { LEARNHARNESS_WEB_SEARCH_TOOL, toVibeEnv, toVibeThinking } from "./cli-config.ts";
import { MistralVibeError } from "./constants.ts";
import { runVibeAcp, VibeLaunchError, type RunVibe } from "./launch.ts";
import { createVibeToolBridge, type PendingToolCall, type VibeToolBridge } from "./tool-bridge.ts";
import { toVibeInput, type AcpPromptBlock, type VibeImageContext } from "./transcript.ts";
import { ensureVibePatch, VIBE_PATCH_REFUSED_EXIT_CODE } from "./patch.ts";
import { createVibeTurnDir, removeVibeTurnDir, type VibeTurnDir } from "./turn-dir.ts";
import { savedWorkAvailable } from "../saved-work-consumption.ts";

const ABORT_MESSAGE = "Request was aborted";
const START_FAILED_MESSAGE = "vibe-acp failed to start";
const MALFORMED_MESSAGE = "vibe-acp emitted malformed output";

/** ACP stop reasons (`session/prompt` result) that end a response normally. */
const STOP_REASONS: Record<string, StopReason> = {
	end_turn: "stop",
	max_tokens: "length",
	max_turn_requests: "length",
};

/** A piece of streamed model output; `messageId` separates Vibe's blocks. */
export type VibeChunk = { kind: "text" | "thinking"; messageId: string; text: string };

/** One `usage_update` notification: the latest call's prompt plus output tokens, and its own output. */
export type VibeUsageUpdate = { used: number; completionTokens: number };

/** The `session/prompt` result: why the run stopped and what it used. */
export type VibeRunResult = { stopReason: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } | null };

function createOutput(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

/** One Pi response, streamed as Vibe sends its text and reasoning. */
class VibeTurn {
	private readonly output: AssistantMessage;
	private started = false;
	private open: { kind: VibeChunk["kind"]; messageId: string; index: number } | undefined;
	finished = false;

	constructor(private readonly stream: AssistantMessageEventStream, model: Model<Api>) {
		this.output = createOutput(model);
	}

	handle(chunk: VibeChunk): void {
		if (this.finished || !chunk.text) return;
		this.start();
		if (this.open?.kind !== chunk.kind || this.open.messageId !== chunk.messageId) {
			this.closeOpen();
			const contentIndex = this.output.content.length;
			if (chunk.kind === "thinking") {
				this.output.content.push({ type: "thinking", thinking: "" });
				this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
			} else {
				this.output.content.push({ type: "text", text: "" });
				this.stream.push({ type: "text_start", contentIndex, partial: this.output });
			}
			this.open = { kind: chunk.kind, messageId: chunk.messageId, index: contentIndex };
		}
		const contentIndex = this.open.index;
		const block = this.output.content[contentIndex]!;
		if (chunk.kind === "thinking") {
			(block as ThinkingContent).thinking += chunk.text;
			this.stream.push({ type: "thinking_delta", contentIndex, delta: chunk.text, partial: this.output });
		} else {
			(block as TextContent).text += chunk.text;
			this.stream.push({ type: "text_delta", contentIndex, delta: chunk.text, partial: this.output });
		}
	}

	getMessage(): AssistantMessage { return this.output; }

	admit(call: ToolCall): void {
		if (this.finished) return;
		this.start();
		this.closeOpen();
		const contentIndex = this.output.content.length;
		this.output.content.push(call);
		this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
		this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		this.output.stopReason = "toolUse";
		this.done();
	}

	/** The run's end: its usage lands on its last response. */
	endWith(result: VibeRunResult | null, errorMessage: string): void {
		if (this.finished) return;
		this.closeOpen();
		if (result?.usage) {
			Object.assign(this.output.usage, {
				input: result.usage.input,
				output: result.usage.output,
				cacheRead: result.usage.cacheRead,
				cacheWrite: result.usage.cacheWrite,
				totalTokens: result.usage.total,
			});
		}
		if (result?.stopReason === "cancelled") {
			this.fail(ABORT_MESSAGE, "aborted");
			return;
		}
		const stopReason = result ? STOP_REASONS[result.stopReason] : undefined;
		if (!stopReason) {
			this.fail(result ? `Mistral Vibe stopped: ${result.stopReason}` : errorMessage, "error");
			return;
		}
		this.start();
		this.output.stopReason = stopReason;
		this.done();
	}

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;
		this.closeOpen();
		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}

	private closeOpen(): void {
		const open = this.open;
		if (!open) return;
		this.open = undefined;
		const block = this.output.content[open.index]!;
		if (block.type === "thinking") this.stream.push({ type: "thinking_end", contentIndex: open.index, content: block.thinking, partial: this.output });
		else if (block.type === "text") this.stream.push({ type: "text_end", contentIndex: open.index, content: block.text, partial: this.output });
	}

	private start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	private done(): void {
		this.finished = true;
		this.stream.push({ type: "done", reason: this.output.stopReason as "stop" | "length" | "toolUse", message: this.output });
		this.stream.end();
	}
}

/** Reads `session/update` notifications that carry model output. */
export function parseVibeChunk(params: Record<string, unknown>): VibeChunk | null {
	const update = params.update as { sessionUpdate?: unknown; messageId?: unknown; content?: { type?: unknown; text?: unknown } } | undefined;
	const kind = update?.sessionUpdate === "agent_message_chunk" ? "text" : update?.sessionUpdate === "agent_thought_chunk" ? "thinking" : null;
	if (!kind || update?.content?.type !== "text" || typeof update.content.text !== "string") return null;
	return { kind, messageId: typeof update.messageId === "string" ? update.messageId : "", text: update.content.text };
}

/** Reads `session/update` notifications that report a model call's usage; its `_meta` counts are cumulative. */
export function parseVibeUsageUpdate(params: Record<string, unknown>): VibeUsageUpdate | null {
	const update = params.update as { sessionUpdate?: unknown; used?: unknown; _meta?: { completionTokens?: unknown } } | undefined;
	if (update?.sessionUpdate !== "usage_update") return null;
	const used = update.used;
	const completionTokens = update._meta?.completionTokens;
	if (typeof used !== "number" || !Number.isFinite(used) || typeof completionTokens !== "number" || !Number.isFinite(completionTokens)) return null;
	return { used, completionTokens };
}

/** Reads the `session/prompt` result. Input counts include cached reads, which Pi keeps apart. */
export function parseVibeRunResult(result: Record<string, unknown>): VibeRunResult {
	const usage = result.usage as Record<string, unknown> | undefined;
	const count = (key: string) => typeof usage?.[key] === "number" && Number.isFinite(usage[key]) ? Math.max(0, usage[key] as number) : 0;
	const inputTokens = count("inputTokens");
	const cached = Math.min(count("cachedReadTokens"), inputTokens);
	return {
		stopReason: typeof result.stopReason === "string" ? result.stopReason : "",
		usage: usage ? {
			input: inputTokens - cached,
			output: count("outputTokens"),
			cacheRead: cached,
			cacheWrite: count("cachedWriteTokens"),
			total: count("totalTokens") || inputTokens + count("outputTokens"),
		} : null,
	};
}

/** Refuses every permission Vibe asks for: bridge tools run on `always`, built-ins are never allowed. */
export function refusePermission(params: Record<string, unknown>): Record<string, unknown> {
	const options = Array.isArray(params.options) ? params.options as { optionId?: unknown; kind?: unknown }[] : [];
	const reject = options.find((option) => option.kind === "reject_once") ?? options.find((option) => option.kind === "reject_always");
	return typeof reject?.optionId === "string"
		? { outcome: { outcome: "selected", optionId: reject.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

type RunSettings = { model: string; thinking: string | undefined; prompt: AcpPromptBlock[] };

class VibeProcess implements LiveProcess {
	toolCallIds: string[] = [];
	private readonly connection: AcpConnection;
	private acpSessionId: string | undefined;
	private stderr = "";
	private ended = false;
	private stopping = false;
	private killTimer: NodeJS.Timeout | undefined;
	private signal: AbortSignal | undefined;
	private workerOwner: AbortSignal | undefined;
	/** Calls handed to Pi and awaiting its results. */
	private admitted: PendingToolCall[] = [];
	private readonly cancelledIds = new Set<string>();
	/** Output streamed while a call was held belongs to the next response. */
	private backlog: VibeChunk[] = [];
	/** The latest `usage_update` and the one before it; a tool continuation keeps both. */
	private latestUsage: VibeUsageUpdate | undefined;
	private previousUsage: VibeUsageUpdate | undefined;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: VibeToolBridge,
		private readonly turnDir: VibeTurnDir,
		private turn: VibeTurn,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly configuration: unknown,
		private conversation: unknown[],
	) {
		this.connection = new AcpConnection(child, {
			onNotification: (method, params) => {
				if (method !== "session/update") return;
				this.recordUsage(params);
				this.handleChunk(parseVibeChunk(params));
			},
			onRequest: (method, params) => {
				if (method === "session/request_permission") return refusePermission(params);
				throw new Error(`${method} is not supported`);
			},
			onProtocolError: () => this.fail(MALFORMED_MESSAGE),
		});
	}

	start(settings: RunSettings, signal: AbortSignal | undefined): void {
		this.child.once("close", (code: number | null) => this.endRun(null, code === VIBE_PATCH_REFUSED_EXIT_CODE ? patchRefusalMessage(this.stderr) : `vibe-acp exited with code ${code}`));
		this.child.once("error", (error) => {
			console.error("vibe-acp process failed:", error);
			this.endRun(null, START_FAILED_MESSAGE);
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-65_536); });
		this.setSignal(signal);
		void this.run(settings);
	}

	private async run(settings: RunSettings): Promise<void> {
		let result: Record<string, unknown>;
		try {
			const { sessionId } = await openAcpSession(this.connection, this.turnDir.cwd);
			this.acpSessionId = sessionId;
			await this.connection.request("session/set_config_option", { sessionId, configId: "model", value: settings.model });
			if (settings.thinking) await this.connection.request("session/set_config_option", { sessionId, configId: "thinking", value: settings.thinking });
			// "ask" with no one to approve refuses every call that lacks an `always` permission.
			await this.connection.request("session/set_config_option", { sessionId, configId: "mode", value: "ask" });
			if (this.stopping) return;
			result = await this.connection.request("session/prompt", { sessionId, prompt: settings.prompt });
		} catch (error) {
			if (error instanceof AcpClosedError) return; // The close handler ends the run.
			this.endRun(null, error instanceof AcpRequestError ? error.message : START_FAILED_MESSAGE);
			return;
		}
		this.endRun(this.runResult(result), "");
	}

	/** The prompt answer's usage covers every call of the turn; the latest `usage_update` describes only the last one. */
	private runResult(result: Record<string, unknown>): VibeRunResult {
		const parsed = parseVibeRunResult(result);
		const latest = this.latestUsage;
		if (!latest) return parsed;
		const output = Math.max(0, latest.completionTokens - (this.previousUsage?.completionTokens ?? 0));
		return { stopReason: parsed.stopReason, usage: { input: Math.max(0, latest.used - output), output, cacheRead: 0, cacheWrite: 0, total: latest.used } };
	}

	canContinue(owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[], results: ToolResultMessage[]): boolean {
		const conversation = conversationForReuse(messages);
		return !this.stopping && !this.ended && owner === this.owner && !!sessionId && sessionId === this.sessionId
			&& isDeepStrictEqual(configuration, this.configuration)
			&& isDeepStrictEqual(conversation.slice(0, this.conversation.length), this.conversation)
			&& conversation.length === this.conversation.length + this.admitted.length
			&& results.length === this.admitted.length
			&& this.admitted.every((call) => results.some((result) => result.toolCallId === call.id && result.toolName === call.name));
	}

	continueTurn(turn: VibeTurn, messages: Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void {
		removeLiveProcess(this);
		const admitted = this.admitted;
		this.admitted = [];
		this.toolCallIds = [];
		this.conversation = structuredClone(conversationForReuse(messages));
		this.turn = turn;
		this.workerOwner = undefined;
		this.setSignal(signal);
		if (this.stopping) return;
		const backlog = this.backlog;
		this.backlog = [];
		for (const chunk of backlog) this.turn.handle(chunk);
		for (const call of admitted) {
			const result = results.find((candidate) => candidate.toolCallId === call.id)!;
			this.bridge.resolveToolCall(call, result);
		}
		this.flushAdmissions();
	}

	kill(): void {
		this.workerOwner = undefined;
		this.setSignal(undefined);
		this.stopChild();
	}

	fail(message: string): void {
		if (this.stopping || this.ended) return;
		this.turn.fail(message, "error");
		this.kill();
	}

	cancelCall(call: PendingToolCall): void {
		this.cancelledIds.add(call.id);
	}

	/**
	 * Only authenticated, schema-valid MCP requests admit side effects; a call's arrival
	 * at the bridge is the signal. One call per Pi response: any concurrent call stays held
	 * and becomes the next response.
	 */
	flushAdmissions(): void {
		if (this.stopping || this.turn.finished || this.admitted.length > 0) return;
		const call = this.bridge.getPendingToolCalls().find((pending) => !this.cancelledIds.has(pending.id));
		if (!call) return;
		const toolCall: ToolCall = { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments };
		this.admitted = [call];
		this.toolCallIds = [call.id];
		this.turn.admit(toolCall);
		this.conversation.push(...structuredClone(conversationForReuse([this.turn.getMessage()])));
		if (this.sessionId) {
			addLiveProcess(this);
			const parkedTurn = this.turn;
			const request = this.signal;
			offerWorkerContinuation(request, {
				message: parkedTurn.getMessage(),
				handoff: (owner) => {
					if (this.turn !== parkedTurn || this.signal !== request || this.stopping || this.ended) return;
					// A parked child now belongs to the worker; continueTurn installs the next request signal.
					this.workerOwner = owner;
					this.setSignal(owner);
					return () => { if (this.turn === parkedTurn && this.workerOwner === owner) this.kill(); };
				},
			});
		} else this.kill(); // No trusted scope: return the call, then use fresh replay.
	}

	private recordUsage(params: Record<string, unknown>): void {
		const update = parseVibeUsageUpdate(params);
		if (!update) return;
		this.previousUsage = this.latestUsage;
		this.latestUsage = update;
	}

	private handleChunk(chunk: VibeChunk | null): void {
		if (!chunk || this.stopping) return;
		if (this.turn.finished) this.backlog.push(chunk);
		else this.turn.handle(chunk);
	}

	private stopChild(): void {
		removeLiveProcess(this);
		if (this.stopping) return;
		this.stopping = true;
		if (this.acpSessionId) this.connection.notify("session/cancel", { sessionId: this.acpSessionId });
		this.child.kill();
		this.killTimer = setTimeout(() => this.child.kill("SIGKILL"), 1000);
		this.killTimer.unref();
	}

	private readonly abort = () => {
		this.turn.fail(ABORT_MESSAGE, "aborted");
		this.kill();
	};

	private setSignal(signal: AbortSignal | undefined): void {
		this.signal?.removeEventListener("abort", this.abort);
		this.signal = signal;
		signal?.addEventListener("abort", this.abort, { once: true });
		if (signal?.aborted) this.abort();
	}

	/** The run is over (its prompt answered, or the agent gone): settle the response and clean up. */
	private endRun(result: VibeRunResult | null, message: string): void {
		if (this.ended) return;
		this.ended = true;
		removeLiveProcess(this);
		this.setSignal(undefined);
		this.connection.close(new AcpClosedError("run ended"));
		if (this.stderr.trim() && !result) console.error("vibe-acp stderr:", this.stderr.trim());
		if (!this.stopping) {
			for (const chunk of this.backlog) this.turn.handle(chunk);
			this.turn.endWith(result, message);
		}
		this.backlog = [];
		this.stopChild();
		this.child.once("close", () => clearTimeout(this.killTimer));
		Promise.all([this.bridge.close(), removeVibeTurnDir(this.turnDir.dir)]).catch((error: unknown) => {
			console.error("vibe-acp cleanup failed:", error);
		});
	}
}

function continueLiveProcess(turn: VibeTurn, owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[], signal: AbortSignal | undefined): boolean {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return false;
	const ids = assistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
	const process = getLiveProcess(ids, owner, sessionId);
	if (!(process instanceof VibeProcess)) return false;
	const trailing = messages.slice(assistantIndex + 1);
	const results = trailing.filter((message) => message.role === "toolResult");
	if (trailing.length !== results.length || !process.canContinue(owner, sessionId, configuration, messages, results)) {
		process.kill();
		return false;
	}
	process.continueTurn(turn, messages, results, signal);
	return true;
}

async function startProcess(
	runVibe: RunVibe,
	turn: VibeTurn,
	model: Model<Api>,
	context: TranscriptContext,
	options: VibeStreamOptions | undefined,
	owner: symbol,
	configuration: unknown,
	thinking: string | undefined,
	imageContext: VibeImageContext | undefined,
): Promise<void> {
	if (options?.signal?.aborted) { turn.fail(ABORT_MESSAGE, "aborted"); return; }
	options?.assertDispatch?.();
	const input = toVibeInput(context.messages, model.input.includes("image"), imageContext);
	// A research turn carries LearnHarness's web search, which needs a search API key: there Vibe's
	// own `web_search` stands in for it, so the model gets one working search tool.
	const research = input.tools.some((tool) => tool.name === LEARNHARNESS_WEB_SEARCH_TOOL);
	const bridgeTools = research ? input.tools.filter((tool) => tool.name !== LEARNHARNESS_WEB_SEARCH_TOOL) : input.tools;
	let vibeProcess: VibeProcess | undefined;
	const bridge = await createVibeToolBridge(bridgeTools, {
		onCall: () => vibeProcess?.flushAdmissions(),
		onError: (error) => vibeProcess?.fail(error.message),
		onCancel: (call) => vibeProcess?.cancelCall(call),
	});
	let turnDir: VibeTurnDir;
	let patchDir: string;
	try {
		patchDir = ensureVibePatch();
		turnDir = await createVibeTurnDir(input.systemPrompt);
	} catch (error) {
		await bridge.close();
		throw error;
	}
	const release = () => Promise.all([bridge.close(), removeVibeTurnDir(turnDir.dir)]);
	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		await release();
		return;
	}

	let child: ChildProcessWithoutNullStreams | null;
	try {
		const env = toVibeEnv({ mcpServersEnv: bridge.mcpServersEnv, bridgePermissionNames: bridge.permissionNames, nativeWebSearch: research, patchDir, promptFile: turnDir.promptFile, sessionId: options?.sessionId });
		options?.assertDispatch?.();
		child = await runVibe({ cwd: turnDir.cwd, env, signal: options?.signal, ...(options?.assertDispatch ? { assertDispatch: options.assertDispatch } : {}) });
	} catch (error) {
		await release();
		throw error;
	}
	if (!child) {
		turn.fail(MistralVibeError.CliNotFound, "error");
		await release();
		return;
	}

	vibeProcess = new VibeProcess(child, bridge, turnDir, turn, owner, options?.sessionId, configuration, structuredClone(conversationForReuse(context.messages)));
	vibeProcess.start({ model: model.id, thinking, prompt: input.prompt }, options?.signal);
}

/** The patch's own reason (one stderr line) when it stopped Vibe rather than let it run unpatched. */
export function patchRefusalMessage(stderr: string): string {
	const reason = /^LearnHarness Vibe patch: (.+)$/m.exec(stderr)?.[1]?.trim();
	return `Mistral Vibe could not be prepared for LearnHarness${reason ? `: ${reason}` : ""}.`;
}

export interface VibeStreamOptions extends SimpleStreamOptions {
	/** Host-only authority for new work; not part of CLI configuration/identity. */
	assertDispatch?: () => void;
}

/** The Vibe stream function, plus the conversation's image context for this turn. */
export type VibeStreamFunction = (
	model: Model<Api>,
	context: TranscriptContext,
	options?: VibeStreamOptions,
	imageContext?: VibeImageContext,
) => AssistantMessageEventStream;

export function createMistralVibeStreamFunction(runVibe: RunVibe): VibeStreamFunction {
	const owner = Symbol("mistral-vibe stream owner");
	return (model, context, options, imageContext) => {
		const stream = createAssistantMessageEventStream();
		const turn = new VibeTurn(stream, model);
		const thinking = toVibeThinking(model, options?.reasoning);
		// An existing session must not keep a stale prompt, tool set, model or level.
		const configuration = { request: configurationForReuse(model, context, thinking ?? "default") };
		if (!savedWorkAvailable(options?.assertDispatch)) { turn.fail(ABORT_MESSAGE, "aborted"); return stream; }
		if (continueLiveProcess(turn, owner, options?.sessionId, configuration, context.messages, options?.signal)) return stream;

		startProcess(runVibe, turn, model, context, options, owner, configuration, thinking, imageContext).catch((error: unknown) => {
			const revoked = !savedWorkAvailable(options?.assertDispatch) || (options?.assertDispatch && error instanceof Error && error.name === "AbortError");
			if (!revoked) console.error("vibe-acp turn failed:", error);
			const aborted = revoked || options?.signal?.aborted;
			turn.fail(aborted ? ABORT_MESSAGE : error instanceof VibeLaunchError ? error.message : START_FAILED_MESSAGE, aborted ? "aborted" : "error");
		});
		return stream;
	};
}

/** A Pi-shaped stream function for one turn's image context. */
export function withVibeImageContext(streamFn: StreamFunction, imageContext: VibeImageContext): StreamFunction {
	const vibe = streamFn as VibeStreamFunction;
	return (model, context, options) => vibe(model, context, options, imageContext);
}

export const streamMistralVibe = createMistralVibeStreamFunction(runVibeAcp);
