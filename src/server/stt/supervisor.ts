/**
 * The dictation supervisor: it owns the bridge child and nothing else.
 *
 * `src/server/stt/bridge.ts` loads native code (libtranscribe + a ggml backend)
 * and speaks the loopback WebSocket the renderer already consumes. This module
 * spawns it, reads its stdout event stream, and decides whether a death is
 * worth restarting — so a `SIGSEGV` in ggml costs one child respawn instead of
 * the teaching loop.
 *
 * What it refuses to do, and why:
 *  - **No spawn without an installed runtime.** `resolveRuntime` is consulted
 *    first; when it finds nothing, the reason it accumulated is reported and
 *    the app starts normally. A missing provider must never be a boot failure.
 *  - **No respawn for a configuration error or a taken port** (child exit 2 and
 *    3). Both are permanent until the user changes something; looping on them
 *    would bury the sentence that says what to change.
 *  - **No swallowed signal.** An exit by signal is named (`SIGSEGV`) in the log
 *    and in the status body, because "the runtime crashed" without the signal
 *    is the least useful half of the fact.
 *
 * State lives on `globalThis`, not in module scope: Next compiles the
 * instrumentation hook and each route as separate entries, so a module-level
 * singleton would be a different object in `GET /api/dictation/status` than the
 * one the boot hook started (the turn-liveness lesson, src/server/turn-liveness.ts).
 */

import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { PATHS } from "../../../config.ts";
import { modelsDir, resolveRuntime, type SttRejection } from "./runtime.ts";

/** Backoff: quick enough to hide a segfault, capped so a broken provider cannot
 *  spin forever. A run that survives `STABLE_RUN_MS` resets the exponent. */
const BACKOFF_INITIAL_MS = 250;
const BACKOFF_MAX_MS = 30_000;
const STABLE_RUN_MS = 30_000;
/** A crash mid-line must not grow the buffer without bound. */
const MAX_LINE_BYTES = 64 * 1024;
/** Native diagnostics (stderr) are only useful for the first death, unread. */
const STDERR_TAIL_BYTES = 4 * 1024;
/**
 * The child's permanent exits, kept in step with `bridge.ts` (`EXIT_CONFIG`,
 * `EXIT_LISTEN`). Duplicated on purpose: importing the child module here would
 * pull the whole WebSocket server into every route that reads the status body.
 */
const EXIT_CONFIG = 2;
const EXIT_LISTEN = 3;

const LOG_PREFIX = "[stt]";

/** What the child reports once the model is loaded and the port is bound. */
export interface DictationModelInfo {
	path: string;
	arch: string;
	variant: string;
	streaming: boolean;
}

export interface DictationDeviceInfo {
	name: string;
	description: string;
}

/**
 * The status body (decision 9 and 10 of
 * `docs/local-stt-implementation-plan.md`). `error` is an availability blocker
 * only — a fault that kept the transcript is reported in `fault`, and a refused
 * language in `languageRefused`, so a working bridge never reads as broken.
 */
export interface DictationStatus {
	available: boolean;
	error: string | null;
	model: DictationModelInfo | null;
	backend: string | null;
	device: DictationDeviceInfo | null;
	/** Everything rejected on the way here: runtime install, then model scan. */
	rejections: Array<{ path: string; reason: string }>;
	/** The last unsupported language the renderer asked for, with the reason. */
	languageRefused: { language: string; reason: string } | null;
	/** The last non-fatal native fault (the transcript was kept). */
	fault: { reason: string; at: number } | null;
}

export interface SttSupervisor {
	start(): void;
	/** Synchronous by design: also runs from `process.on("exit")`. */
	stop(): void;
	status(): DictationStatus;
	/** How the child last died — the nameable signal for logs and tests. */
	readonly lastExit: { code: number | null; signal: string | null; at: number } | null;
	/** Spawn attempts so far: one plus every restart. */
	readonly spawnCount: number;
}

export interface SupervisorDeps {
	env?: Record<string, string | undefined>;
	/** `PATHS.data`; the runtime prefix and models dir derive from its parent. */
	dataDir?: string;
	/** The child entry. Defaults to `<PATHS.root>/src/server/stt/bridge.ts`.
	 *  NOT `import.meta.url`: Turbopack's dev server rewrites the URL of the
	 *  modules reached through `instrumentation.ts` to a copied asset under
	 *  `.next/dev/server/assets/bridge.<hash>.ts`, which node refuses to run
	 *  ("Cannot use import statement outside a module") — its sibling imports
	 *  point at a hashed directory name anyway. `PATHS.root` is the seam
	 *  `PATHS.teacherPrompt` already uses: the repo in dev, the traced copy
	 *  root when packaged (phase D traces all five files there). */
	bridgePath?: string;
	log?: (line: string) => void;
}

/** The `LH_STT_PLAN` payload. The shape belongs to the child's
 *  `planFromEnvironment`; the port is deliberately absent — decision 2 fixes it
 *  in the child, so there is no second place to change it. */
interface ChildPlan {
	bindingEntry: string;
	env: { TRANSCRIBE_LIBRARY?: string };
	backend: string;
	modelsDir: string;
	modelOverride: string | null;
}

interface ReadyState {
	model: DictationModelInfo | null;
	backend: string;
	device: DictationDeviceInfo | null;
}

interface State {
	started: boolean;
	stopping: boolean;
	child: ChildProcess | null;
	timer: NodeJS.Timeout | null;
	/** Why dictation will stay unavailable until the user changes something. */
	permanent: string | null;
	lastError: string | null;
	lastExit: { code: number | null; signal: string | null; at: number } | null;
	ready: ReadyState | null;
	rejections: SttRejection[];
	modelRejections: Array<{ path: string; reason: string }>;
	languageRefused: { language: string; reason: string } | null;
	fault: { reason: string; at: number } | null;
	spawnCount: number;
	failures: number;
	startedAt: number;
	stdoutBuffer: string;
	stderr: string;
	/** Set when spawn itself failed, so the 'exit' that follows cannot restart. */
	spawnFailed: boolean;
}

type Json = Record<string, unknown>;

function record(value: unknown): Json | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null;
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function rejectionRows(items: unknown): Array<{ path: string; reason: string }> {
	if (!Array.isArray(items)) return [];
	return items.flatMap((item) => {
		const row = record(item);
		const reason = row ? text(row.reason) : null;
		if (!row || !reason) return [];
		return [{ path: text(row.path) ?? "", reason }];
	});
}

/**
 * Where the child lives. Exported because the default is only observable at
 * spawn time — a wrong path costs a restart loop with node's own syntax error in
 * the status body, which is exactly how the dev-mode asset rewrite was found.
 */
export function bridgeEntry(root: string = PATHS.root): string {
	return path.join(root, "src", "server", "stt", "bridge.ts");
}

export function createSttSupervisor(deps: SupervisorDeps = {}): SttSupervisor {
	const env = deps.env ?? process.env;
	const dataDir = deps.dataDir ?? PATHS.data;
	const bridgePath = deps.bridgePath ?? bridgeEntry();
	const log = deps.log ?? ((line: string) => console.log(`${LOG_PREFIX} ${line}`));

	const state: State = {
		started: false,
		stopping: false,
		child: null,
		timer: null,
		permanent: null,
		lastError: null,
		lastExit: null,
		ready: null,
		rejections: [],
		modelRejections: [],
		languageRefused: null,
		fault: null,
		spawnCount: 0,
		failures: 0,
		startedAt: 0,
		stdoutBuffer: "",
		stderr: "",
		spawnFailed: false,
	};

	/** Null plan means nothing is installed: report every reason, spawn nothing. */
	let plan: ChildPlan | null = null;

	function rejections(): Array<{ path: string; reason: string }> {
		return [
			...state.rejections.map((item) => ({ path: item.path, reason: item.reason })),
			...state.modelRejections,
		];
	}

	function status(): DictationStatus {
		const ready = state.ready;
		return {
			available: state.child !== null && ready !== null && state.permanent === null && !state.stopping,
			error: state.permanent ?? state.lastError,
			model: ready?.model ?? null,
			backend: ready?.backend ?? null,
			device: ready?.device ?? null,
			rejections: rejections(),
			languageRefused: state.languageRefused,
			fault: state.fault,
		};
	}

	function stderrTail(): string | null {
		const tail = state.stderr.trim();
		return tail.length > 0 ? tail : null;
	}

	/**
	 * The informative line of a stderr block: node's module-not-found prints a
	 * stack whose first line is a loader frame, so "the first line" is noise.
	 * The sentence a user needs is the one naming the error.
	 */
	function stderrLine(): string | null {
		const lines = (stderrTail() ?? "").split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
		return lines.find((line) => /error/i.test(line)) ?? lines[0] ?? null;
	}

	/** The child died in a way no restart can fix — say what to fix. */
	function giveUp(sentence: string): void {
		state.permanent = sentence;
		state.lastError = sentence;
		log(sentence);
	}

	function scheduleRestart(): void {
		const runMs = Date.now() - state.startedAt;
		if (runMs >= STABLE_RUN_MS) state.failures = 0;
		const delay = Math.min(BACKOFF_INITIAL_MS * 2 ** state.failures, BACKOFF_MAX_MS);
		state.failures += 1;
		log(`restarting the dictation runtime in ${delay} ms`);
		state.timer = setTimeout(() => {
			state.timer = null;
			spawnChild();
		}, delay);
		// A pending restart must not keep the server alive on its own.
		state.timer.unref?.();
	}

	function handleEvent(event: Json): void {
		switch (event.type) {
			case "ready": {
				const model = record(event.model);
				const device = record(event.device);
				state.ready = {
					model: model && text(model.path) ? {
						path: text(model.path) ?? "",
						arch: text(model.arch) ?? "",
						variant: text(model.variant) ?? "",
						streaming: model.streaming === true,
					} : null,
					backend: text(event.backend) ?? "unknown",
					device: device && text(device.name) ? {
						name: text(device.name) ?? "",
						description: text(device.description) ?? "",
					} : null,
				};
				state.lastError = null;
				log(`dictation runtime ready on port ${event.port ?? "?"} (${state.ready.backend}); model ${state.ready.model?.path ?? "unknown"}`);
				return;
			}
			case "rejections":
				state.modelRejections = rejectionRows(event.items);
				for (const item of state.modelRejections) log(`skipping model ${item.path}: ${item.reason}`);
				return;
			case "language-refused": {
				const language = text(event.requested) ?? "unknown";
				const reason = text(event.reason) ?? "the model does not support that language";
				state.languageRefused = { language, reason };
				log(`refused language ${language}: ${reason}`);
				return;
			}
			case "session":
				log(`dictation session ${String(event.phase)}${text(event.language) ? ` (${text(event.language)})` : ""}`);
				return;
			case "error": {
				const reason = text(event.reason) ?? "unknown error";
				if (event.fatal === true) state.lastError = reason;
				else state.fault = { reason, at: Date.now() };
				log(`${event.fatal === true ? "error" : "fault"}: ${reason}`);
				return;
			}
			default:
				return;
		}
	}

	function consumeStdout(chunk: string): void {
		state.stdoutBuffer += chunk;
		let index = state.stdoutBuffer.indexOf("\n");
		while (index >= 0) {
			const line = state.stdoutBuffer.slice(0, index).trim();
			state.stdoutBuffer = state.stdoutBuffer.slice(index + 1);
			if (line) {
				try {
					const event = record(JSON.parse(line));
					if (event) handleEvent(event);
				} catch {
					// Not our protocol; a stray print in native code is not an error.
					log(`unparsed runtime output: ${line.slice(0, 200)}`);
				}
			}
			index = state.stdoutBuffer.indexOf("\n");
		}
		if (state.stdoutBuffer.length > MAX_LINE_BYTES) {
			log(`discarded ${state.stdoutBuffer.length} bytes of unterminated runtime output`);
			state.stdoutBuffer = "";
		}
	}

	function handleExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
		if (state.child !== child) return; // a child we already stopped
		state.child = null;
		state.ready = null;
		state.stdoutBuffer = "";
		state.lastExit = { code, signal, at: Date.now() };
		if (state.stopping || state.spawnFailed) return;

		const crashed = signal
			? `dictation runtime crashed: ${signal}`
			: `dictation runtime exited with code ${code}`;

		if (code === EXIT_CONFIG) {
			giveUp(state.lastError ?? stderrLine() ?? `${crashed} during configuration`);
			return;
		}
		if (code === EXIT_LISTEN) {
			giveUp(state.lastError ?? stderrLine() ?? `${crashed} while binding its port`);
			return;
		}
		const tail = stderrTail();
		// A child that dies without printing its own reason (node refusing to
		// load the entry, a native abort) leaves the answer on stderr. One line
		// of it belongs in the status sentence, not just in the log.
		const reason = state.lastError;
		state.lastError = reason ?? (stderrLine() ? `${crashed}: ${stderrLine()}` : crashed);
		if (tail) log(`runtime stderr: ${tail}`);
		log(reason ? `${crashed}: ${reason}` : state.lastError);
		scheduleRestart();
	}

	function spawnChild(): void {
		if (!plan || state.stopping) return;
		const childEnv: Record<string, string | undefined> = { ...env };
		for (const [key, value] of Object.entries(plan.env)) if (value) childEnv[key] = value;
		childEnv.LH_STT_PLAN = JSON.stringify(plan);
		// Packaged: process.execPath IS the app binary, and that binary only
		// behaves as node under this flag. Dev: plain node ignores it.
		if (process.versions.electron) childEnv.ELECTRON_RUN_AS_NODE = "1";
		// The child resolves its own model and prints one JSON object per line;
		// stdin stays a pipe so nothing it ever reads can block on a closed fd.
		const child = spawn(process.execPath, [bridgePath], {
			env: childEnv as NodeJS.ProcessEnv,
			stdio: ["pipe", "pipe", "pipe"] as const,
			detached: false,
			windowsHide: true,
		});

		state.child = child;
		state.spawnCount += 1;
		state.startedAt = Date.now();
		state.stdoutBuffer = "";
		state.stderr = "";
		state.spawnFailed = false;
		state.modelRejections = [];

		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => consumeStdout(chunk));
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			state.stderr = (state.stderr + chunk).slice(-STDERR_TAIL_BYTES);
		});
		child.on("error", (error: Error) => {
			// No 'exit' follows a failed spawn: this IS the end of that attempt.
			state.spawnFailed = true;
			state.child = null;
			state.ready = null;
			giveUp(`cannot start the dictation runtime (${bridgePath}): ${error.message}`);
		});
		child.on("exit", (code, signal) => handleExit(child, code, signal));
	}

	function start(): void {
		if (state.started) return;
		state.started = true;
		const resolution = resolveRuntime({ env, dataDir });
		state.rejections = resolution.rejections;
		if (!resolution.plan) {
			giveUp(
				resolution.rejections.map((item) => `${item.path}: ${item.reason}`).join("; ") ||
				"no local dictation runtime is installed",
			);
			return;
		}
		plan = {
			bindingEntry: resolution.plan.bindingEntry,
			env: resolution.plan.env,
			backend: resolution.plan.backend,
			modelsDir: modelsDir(dataDir),
			modelOverride: env.LH_STT_MODEL?.trim() || null,
		};
		log(`starting the dictation runtime (${resolution.plan.bindingEntry}, backend ${resolution.plan.backend})`);
		spawnChild();
	}

	function stop(): void {
		state.stopping = true;
		if (state.timer) {
			clearTimeout(state.timer);
			state.timer = null;
		}
		const child = state.child;
		state.child = null;
		state.ready = null;
		if (!child) return;
		try {
			child.kill("SIGTERM");
		} catch {
			// Already gone; there is nothing left to stop.
		}
	}

	return {
		start,
		stop,
		status,
		get lastExit() { return state.lastExit; },
		get spawnCount() { return state.spawnCount; },
	};
}

interface LhGlobal {
	__lhSttSupervisor?: SttSupervisor;
	__lhSttHooksInstalled?: boolean;
}

function globals(): typeof globalThis & LhGlobal {
	return globalThis as typeof globalThis & LhGlobal;
}

/**
 * The process-wide supervisor, started by `instrumentation.ts`. Idempotent:
 * Next can call the hook more than once (dev reloads), and a second bridge
 * would fight the first for port 8765.
 */
export function startSttSupervisor(deps: SupervisorDeps = {}): SttSupervisor {
	const g = globals();
	const existing = g.__lhSttSupervisor;
	if (existing) return existing;
	const supervisor = createSttSupervisor(deps);
	g.__lhSttSupervisor = supervisor;
	installShutdownHooks(supervisor);
	supervisor.start();
	return supervisor;
}

function installShutdownHooks(supervisor: SttSupervisor): void {
	const g = globals();
	if (g.__lhSttHooksInstalled) return;
	g.__lhSttHooksInstalled = true;
	// The child is in our process group, so an orphan outlives us and holds
	// port 8765 until the next start reports it as foreign. Kill it on the way
	// out — "exit" only admits synchronous work, and kill() is synchronous.
	process.once("exit", () => supervisor.stop());
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		const onSignal = (): void => {
			supervisor.stop();
			// Listening suppresses Node's default termination. Re-raise when no
			// other handler wants the signal (next dev installs its own, and a
			// plain `npm start` installs none) so Ctrl-C still ends the server.
			if (process.listenerCount(signal) === 1) {
				process.removeListener(signal, onSignal);
				process.kill(process.pid, signal);
			}
		};
		process.once(signal, onSignal);
	}
}

/** The status route's data source. Never throws and never starts anything. */
export function dictationStatus(): DictationStatus {
	const supervisor = globals().__lhSttSupervisor;
	if (supervisor) return supervisor.status();
	return {
		available: false,
		error: "the dictation runtime supervisor is not running (the server has not started it)",
		model: null,
		backend: null,
		device: null,
		rejections: [],
		languageRefused: null,
		fault: null,
	};
}

/** Stop and forget the process-wide supervisor (server shutdown, tests). */
export function stopSttSupervisor(): void {
	const g = globals();
	g.__lhSttSupervisor?.stop();
	g.__lhSttSupervisor = undefined;
}
