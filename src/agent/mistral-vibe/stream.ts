import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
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
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

import { offerWorkerContinuation } from "../worker-request-admission.ts";
import { addLiveProcess, getLiveProcess, removeLiveProcess, type LiveProcess } from "../claude-code/live-processes.ts";
import { configurationForReuse, conversationForReuse } from "../claude-code/reuse-context.ts";
import { toVibeArgs, toVibeEnv, toVibeThinking } from "./cli-config.ts";
import { MistralVibeError } from "./constants.ts";
import { parseVibeEntry, parseVibeExport, type VibeExport, type VibeEntryEvent } from "./entries.ts";
import { createVibeLauncher, VibeLaunchError, type RunVibe } from "./launch.ts";
import { createVibeToolBridge, type PendingToolCall, type VibeToolBridge } from "./tool-bridge.ts";
import { toVibeInput } from "./transcript.ts";

const PRIVATE_FILE_MODE = 0o600;
const ABORT_MESSAGE = "Request was aborted";
const START_FAILED_MESSAGE = "vibe CLI failed to start";

/** Vibe's headless outcomes (export.json `outcome`) that end a response normally. */
const STOP_OUTCOMES: Record<string, StopReason> = {
	finished: "stop",
	turn_limit: "length",
	token_limit: "length",
};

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

/** One Pi response. Vibe prints whole entries, so each block streams as one delta. */
class VibeTurn {
	private readonly output: AssistantMessage;
	private started = false;
	finished = false;

	constructor(private readonly stream: AssistantMessageEventStream, model: Model<Api>) {
		this.output = createOutput(model);
	}

	handle(event: VibeEntryEvent): void {
		if (this.finished) return;
		this.start();
		const contentIndex = this.output.content.length;
		if (event.type === "thinking") {
			this.output.content.push({ type: "thinking", thinking: event.text });
			this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
			this.stream.push({ type: "thinking_delta", contentIndex, delta: event.text, partial: this.output });
			this.stream.push({ type: "thinking_end", contentIndex, content: event.text, partial: this.output });
			return;
		}
		this.output.content.push({ type: "text", text: event.text });
		this.stream.push({ type: "text_start", contentIndex, partial: this.output });
		this.stream.push({ type: "text_delta", contentIndex, delta: event.text, partial: this.output });
		this.stream.push({ type: "text_end", contentIndex, content: event.text, partial: this.output });
	}

	getMessage(): AssistantMessage { return this.output; }

	admit(call: ToolCall): void {
		if (this.finished) return;
		this.start();
		const contentIndex = this.output.content.length;
		this.output.content.push(call);
		this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
		this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		this.output.stopReason = "toolUse";
		this.done();
	}

	/** Process exit with its export: usage of the whole run lands on its last response. */
	endWith(result: VibeExport | null, exitMessage: string): void {
		if (this.finished) return;
		if (result) {
			const cached = Math.min(result.cachedInputTokens, result.inputTokens);
			Object.assign(this.output.usage, {
				input: result.inputTokens - cached,
				output: result.outputTokens,
				cacheRead: cached,
				cacheWrite: 0,
				totalTokens: result.inputTokens + result.outputTokens,
			});
		}
		const stopReason = result ? STOP_OUTCOMES[result.outcome] : undefined;
		if (!stopReason) {
			this.fail(result?.error ?? exitMessage, "error");
			return;
		}
		this.start();
		this.output.stopReason = stopReason;
		this.done();
	}

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;
		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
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

type TurnFiles = { cwd: string; privateDir: string; promptFile: string; systemPromptFile: string; outputDir: string };

async function createTurnFiles(systemPrompt: string, prompt: string): Promise<TurnFiles> {
	const cwd = await mkdtemp(join(tmpdir(), "learnharness-mistral-vibe-"));
	try {
		const privateDir = await mkdtemp(join(tmpdir(), "learnharness-mistral-vibe-config-"));
		const files = {
			cwd,
			privateDir,
			promptFile: join(privateDir, "prompt.md"),
			// Vibe refuses a blank system prompt rather than falling back silently.
			systemPromptFile: join(privateDir, "system-prompt.md"),
			outputDir: join(privateDir, "output"),
		};
		await writeFile(files.systemPromptFile, systemPrompt.trim() ? systemPrompt : "You are a helpful tutor.", { mode: PRIVATE_FILE_MODE });
		await writeFile(files.promptFile, prompt, { mode: PRIVATE_FILE_MODE });
		return files;
	} catch (error) {
		await rm(cwd, { recursive: true, force: true });
		throw error;
	}
}

async function removeTurnResources(bridge: VibeToolBridge, files: TurnFiles): Promise<void> {
	await Promise.all([
		bridge.close(),
		rm(files.cwd, { recursive: true, force: true }),
		rm(files.privateDir, { recursive: true, force: true }),
	]);
}

async function readExport(outputDir: string): Promise<VibeExport | null> {
	try {
		return parseVibeExport(await readFile(join(outputDir, "export.json"), "utf8"));
	} catch {
		return null;
	}
}

class VibeProcess implements LiveProcess {
	toolCallIds: string[] = [];
	private stderr = "";
	private closed = false;
	private stopping = false;
	private killTimer: NodeJS.Timeout | undefined;
	private signal: AbortSignal | undefined;
	private workerOwner: AbortSignal | undefined;
	/** Calls handed to Pi and awaiting its results. */
	private admitted: PendingToolCall[] = [];
	private readonly cancelledIds = new Set<string>();
	/** Entries printed while a call was held belong to the next response. */
	private backlog: VibeEntryEvent[] = [];
	private readonly seenEntries = new Set<string>();

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: VibeToolBridge,
		private readonly files: TurnFiles,
		private turn: VibeTurn,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly configuration: unknown,
		private conversation: unknown[],
	) {}

	start(signal: AbortSignal | undefined): void {
		this.child.once("close", (code: number | null) => { void this.handleClose(`vibe CLI exited with code ${code}`); });
		this.child.once("error", (error) => {
			console.error("vibe CLI process failed:", error);
			this.turn.fail(START_FAILED_MESSAGE, "error");
			void this.handleClose(START_FAILED_MESSAGE);
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-65_536); });
		this.child.stdin.on("error", (error) => console.error("vibe CLI stdin closed early:", error));
		// The prompt comes from --prompt-file; nothing is ever written to stdin.
		this.child.stdin.end();
		createInterface({ input: this.child.stdout }).on("line", (line) => this.handleLine(line));
		this.setSignal(signal);
	}

	canContinue(owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[], results: ToolResultMessage[]): boolean {
		const conversation = conversationForReuse(messages);
		return !this.stopping && !this.closed && owner === this.owner && !!sessionId && sessionId === this.sessionId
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
		for (const event of backlog) this.turn.handle(event);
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
		if (this.stopping || this.closed) return;
		this.turn.fail(message, "error");
		this.kill();
	}

	cancelCall(call: PendingToolCall): void {
		this.cancelledIds.add(call.id);
	}

	/**
	 * Only authenticated, schema-valid MCP requests admit side effects. Vibe streams a tool
	 * call only after it ran, so the call's arrival is the signal. One call per Pi response:
	 * any concurrent call stays held and becomes the next response.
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
					if (this.turn !== parkedTurn || this.signal !== request || this.stopping || this.closed) return;
					// A parked child now belongs to the worker; continueTurn installs the next request signal.
					this.workerOwner = owner;
					this.setSignal(owner);
					return () => { if (this.turn === parkedTurn && this.workerOwner === owner) this.kill(); };
				},
			});
		} else this.kill(); // No trusted scope: return the call, then use fresh replay.
	}

	private stopChild(): void {
		removeLiveProcess(this);
		if (this.stopping || this.closed) return;
		this.stopping = true;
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

	private handleLine(line: string): void {
		if (this.stopping || !line.trim()) return;
		let parsed: ReturnType<typeof parseVibeEntry>;
		try { parsed = parseVibeEntry(line); } catch { this.fail("vibe CLI emitted malformed stream output"); return; }
		if (!parsed || this.seenEntries.has(parsed.id)) return;
		this.seenEntries.add(parsed.id);
		if (!parsed.event) return;
		if (this.turn.finished) this.backlog.push(parsed.event);
		else this.turn.handle(parsed.event);
	}

	private async handleClose(message: string): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.killTimer);
		removeLiveProcess(this);
		this.setSignal(undefined);
		if (this.stderr.trim()) console.error("vibe CLI stderr:", this.stderr.trim());
		const result = this.stopping ? null : await readExport(this.files.outputDir);
		for (const event of this.backlog) this.turn.handle(event);
		this.backlog = [];
		this.turn.endWith(result, message);
		removeTurnResources(this.bridge, this.files).catch((error: unknown) => {
			console.error("vibe CLI cleanup failed:", error);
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
	options: SimpleStreamOptions | undefined,
	owner: symbol,
	configuration: unknown,
	thinking: string | undefined,
): Promise<void> {
	if (options?.signal?.aborted) { turn.fail(ABORT_MESSAGE, "aborted"); return; }
	const input = toVibeInput(context.messages, model.input.includes("image"));
	let vibeProcess: VibeProcess | undefined;
	const bridge = await createVibeToolBridge(input.tools, input.images, {
		onCall: () => vibeProcess?.flushAdmissions(),
		onError: (error) => vibeProcess?.fail(error.message),
		onCancel: (call) => vibeProcess?.cancelCall(call),
	});
	let files: TurnFiles;
	try {
		files = await createTurnFiles(input.systemPrompt, input.prompt);
	} catch (error) {
		await bridge.close();
		throw error;
	}
	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		await removeTurnResources(bridge, files);
		return;
	}

	let child: ChildProcessWithoutNullStreams | null;
	try {
		const args = toVibeArgs({ model: model.id, thinking, promptFile: files.promptFile, systemPromptFile: files.systemPromptFile, outputDir: files.outputDir });
		const env = toVibeEnv({ mcpServersEnv: bridge.mcpServersEnv, bridgePermissionNames: bridge.permissionNames });
		child = await runVibe(args, { cwd: files.cwd, env, signal: options?.signal });
	} catch (error) {
		await removeTurnResources(bridge, files);
		throw error;
	}
	if (!child) {
		turn.fail(MistralVibeError.CliNotFound, "error");
		await removeTurnResources(bridge, files);
		return;
	}

	vibeProcess = new VibeProcess(child, bridge, files, turn, owner, options?.sessionId, configuration, structuredClone(conversationForReuse(context.messages)));
	vibeProcess.start(options?.signal);
}

export function createMistralVibeStreamFunction(runVibe: RunVibe): StreamFunction<Api, SimpleStreamOptions> {
	const owner = Symbol("mistral-vibe stream owner");
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const turn = new VibeTurn(stream, model);
		const thinking = toVibeThinking(model, options?.reasoning);
		// An existing child must not keep a stale prompt, tool set, model or level.
		const configuration = { request: configurationForReuse(model, context, thinking ?? "default") };
		if (continueLiveProcess(turn, owner, options?.sessionId, configuration, context.messages, options?.signal)) return stream;

		startProcess(runVibe, turn, model, context, options, owner, configuration, thinking).catch((error: unknown) => {
			console.error("vibe CLI turn failed:", error);
			turn.fail(options?.signal?.aborted ? ABORT_MESSAGE : error instanceof VibeLaunchError ? error.message : START_FAILED_MESSAGE, options?.signal?.aborted ? "aborted" : "error");
		});
		return stream;
	};
}

export const streamMistralVibe = createMistralVibeStreamFunction(createVibeLauncher());
