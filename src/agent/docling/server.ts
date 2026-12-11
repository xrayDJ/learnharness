import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DoclingClient } from "@docling/docling-client";
import { DOCLING_PRESETS, type DoclingPlan } from "./runtime.ts";

/**
 * The one docling-serve LearnHarness runs (owner decisions, 2026-12-10/11):
 * started on the first PDF, on 127.0.0.1 with a free port and a per-launch API
 * key, fully offline, one worker; stopped after ten idle minutes and on the
 * way out. docling-serve cannot cancel a running conversion, so a cancelled
 * read kills the server (`restart`): the GPU frees at once and the next PDF
 * starts a fresh one.
 *
 * The server runs in its own process group (detached) so a kill reaches its
 * workers too; the exit hooks below make sure it never outlives us.
 */

export const DOCLING_IDLE_MS = 10 * 60_000;
const READY_TIMEOUT_MS = 180_000;
const STOP_GRACE_MS = 5_000;
const STDERR_TAIL_CHARS = 4_000;
/** docling-serve's own ceiling (max_document_timeout): a read is cancelled, never timed out. */
const JOB_TIMEOUT_MS = 7 * 24 * 60 * 60_000;

/** Variables that would point the venv's torch or Python at something else. */
const DROPPED_ENV = /^(LD_LIBRARY_PATH|LD_PRELOAD|DYLD_LIBRARY_PATH|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|VIRTUAL_ENV|ROCM_PATH|HIP_PATH|HF_.*|TRANSFORMERS_.*|DOCLING_.*|UVICORN_.*)$/;

export interface RunningDocling {
	client: DoclingClient;
	/** The device docling reported for the model, once it has loaded one. */
	device(): string | null;
}

export interface DoclingServerDeps {
	spawn?: typeof spawn;
	freePort?: () => Promise<number>;
	createClient?: (baseUrl: string, apiKey: string) => DoclingClient;
	idleMs?: number;
	/** Signals the server's process group (tests never touch real processes). */
	killGroup?: (child: ChildProcess, signal: NodeJS.Signals) => void;
	/** Install the process exit hooks on first start (off in tests). */
	exitHooks?: boolean;
}

interface Running {
	child: ChildProcess;
	client: DoclingClient;
	stderr: string;
	device: string | null;
}

/** Pages read at once: the model's batch on a GPU, docling's default 4 on a CPU (owner decision, 2026-12-12). */
export function doclingPageBatchSize(plan: Pick<DoclingPlan, "preset" | "accelerator">): number {
	return plan.accelerator === "cpu" ? 4 : DOCLING_PRESETS[plan.preset].pageBatchSize;
}

/** CPU-only installs leave 2 logical cores free so the computer stays usable (owner decision, 2026-12-12). */
export function doclingCpuThreads(cpus: number): number {
	return Math.max(1, cpus - 2);
}

export function doclingServerEnv(plan: DoclingPlan, apiKey: string, parent: Record<string, string | undefined>, cpus = os.availableParallelism()): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(parent)) {
		if (value !== undefined && !DROPPED_ENV.test(key)) env[key] = value;
	}
	return {
		...env,
		// Offline: the weights are on disk; nothing may be fetched at runtime.
		HF_HUB_OFFLINE: "1",
		TRANSFORMERS_OFFLINE: "1",
		HF_HUB_DISABLE_TELEMETRY: "1",
		HF_HOME: path.join(/* turbopackIgnore: true */ plan.runtimeDir, "hf"),
		// transformers otherwise downloads "hub kernels" (compiled GPU code) on first use.
		USE_HUB_KERNELS: "NO",
		// MIOpen's algorithm timing fails on gfx1151 ("Invalid elapsed time");
		// FAST picks without timing. Ignored off ROCm.
		MIOPEN_FIND_MODE: "FAST",
		DOCLING_SERVE_API_KEY: apiKey,
		DOCLING_SERVE_ENABLE_UI: "false",
		DOCLING_SERVE_ENABLE_API_DOCS: "false",
		DOCLING_SERVE_ENABLE_REMOTE_SERVICES: "false",
		DOCLING_SERVE_ALLOW_EXTERNAL_PLUGINS: "false",
		DOCLING_SERVE_ARTIFACTS_PATH: plan.modelsDir,
		DOCLING_SERVE_SCRATCH_PATH: path.join(/* turbopackIgnore: true */ plan.runtimeDir, "scratch"),
		DOCLING_SERVE_ENG_LOC_NUM_WORKERS: "1",
		DOCLING_SERVE_LOAD_MODELS_AT_BOOT: "false",
		DOCLING_PERF_PAGE_BATCH_SIZE: String(doclingPageBatchSize(plan)),
		// Setup records cpu when torch saw no GPU or the GPU failed its check. PyTorch
		// takes its thread count from OMP_NUM_THREADS; docling's own models from DOCLING_NUM_THREADS.
		...(plan.accelerator === "cpu"
			? { DOCLING_DEVICE: "cpu", OMP_NUM_THREADS: String(doclingCpuThreads(cpus)), DOCLING_NUM_THREADS: String(doclingCpuThreads(cpus)) }
			: {}),
	};
}

function defaultFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.unref();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address ? address.port : 0;
			probe.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
		});
	});
}

function defaultClient(baseUrl: string, apiKey: string): DoclingClient {
	return new DoclingClient({ baseUrl, apiKey, statusWatcher: "polling", jobTimeoutMs: JOB_TIMEOUT_MS, httpRetries: 0 });
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	try {
		process.kill(-child.pid, signal);
	} catch {
		try { child.kill(signal); } catch { /* already gone */ }
	}
}

function lastLine(text: string): string {
	const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
	return lines.at(-1)?.slice(0, 300) ?? "";
}

export class DoclingServer {
	#deps: Required<DoclingServerDeps>;
	#running: Running | null = null;
	#starting: Promise<Running> | null = null;
	#startingPlan: DoclingPlan | null = null;
	#plan: DoclingPlan | null = null;
	#busy = 0;
	/** Bumped by stop(): a start that finishes after it must not survive. */
	#generation = 0;
	#idleTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(deps: DoclingServerDeps = {}) {
		this.#deps = {
			spawn: deps.spawn ?? spawn,
			freePort: deps.freePort ?? defaultFreePort,
			createClient: deps.createClient ?? defaultClient,
			idleMs: deps.idleMs ?? DOCLING_IDLE_MS,
			killGroup: deps.killGroup ?? killGroup,
			exitHooks: deps.exitHooks ?? true,
		};
	}

	/** Run `work` against a ready server; the idle clock stops while it runs. */
	async use<T>(plan: DoclingPlan, signal: AbortSignal | undefined, work: (server: RunningDocling) => Promise<T>): Promise<T> {
		this.#busy += 1;
		this.#clearIdle();
		try {
			const running = await this.#ensure(plan, signal);
			return await work({ client: running.client, device: () => running.device });
		} finally {
			this.#busy -= 1;
			if (this.#busy === 0) this.#armIdle();
		}
	}

	get running(): boolean {
		return this.#running !== null;
	}

	/** Kill the server now (cancelled read, idle, shutdown). Synchronous: also runs from `process.on("exit")`. */
	stop(): void {
		this.#generation += 1;
		this.#clearIdle();
		const running = this.#running;
		this.#running = null;
		this.#starting = null;
		if (!running) return;
		void running.client.close().catch(() => {});
		this.#deps.killGroup(running.child, "SIGTERM");
		const force = setTimeout(() => this.#deps.killGroup(running.child, "SIGKILL"), STOP_GRACE_MS);
		force.unref();
		running.child.once("exit", () => clearTimeout(force));
	}

	/** The exit hook: no timers survive "exit", so kill outright. */
	kill(): void {
		this.#generation += 1;
		const running = this.#running;
		this.#running = null;
		if (running) this.#deps.killGroup(running.child, "SIGKILL");
	}

	#clearIdle(): void {
		if (this.#idleTimer) clearTimeout(this.#idleTimer);
		this.#idleTimer = null;
	}

	#armIdle(): void {
		this.#clearIdle();
		if (!this.#running) return;
		this.#idleTimer = setTimeout(() => this.stop(), this.#deps.idleMs);
		this.#idleTimer.unref();
	}

	async #ensure(plan: DoclingPlan, signal: AbortSignal | undefined): Promise<Running> {
		signal?.throwIfAborted();
		// A different install (setup switched size) needs a different server.
		if (this.#running && this.#plan && !samePlan(this.#plan, plan)) this.stop();
		if (this.#running && this.#running.child.exitCode === null && this.#running.child.signalCode === null) return this.#running;
		if (!this.#starting || (this.#startingPlan && !samePlan(this.#startingPlan, plan))) {
			this.#startingPlan = plan;
			this.#starting = this.#start(plan).finally(() => {
				this.#starting = null;
				this.#startingPlan = null;
			});
		}
		const starting = this.#starting;
		if (!signal) return starting;
		return new Promise<Running>((resolve, reject) => {
			const onAbort = () => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
			signal.addEventListener("abort", onAbort, { once: true });
			starting.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		});
	}

	async #start(plan: DoclingPlan): Promise<Running> {
		if (this.#deps.exitHooks) installExitHooks(this);
		const generation = this.#generation;
		const port = await this.#deps.freePort();
		const apiKey = randomBytes(24).toString("base64url");
		const child = this.#deps.spawn(plan.serveBinary, ["run", "--host", "127.0.0.1", "--port", String(port)], {
			env: doclingServerEnv(plan, apiKey, process.env) as NodeJS.ProcessEnv,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
			windowsHide: true,
		});
		const running: Running = {
			child,
			client: this.#deps.createClient(`http://127.0.0.1:${port}`, apiKey),
			stderr: "",
			device: null,
		};
		const onOutput = (chunk: Buffer | string) => {
			const text = String(chunk);
			running.stderr = (running.stderr + text).slice(-STDERR_TAIL_CHARS);
			const device = /Using device: (\S+)/.exec(text)?.[1];
			if (device) running.device = device;
		};
		child.stdout?.on("data", onOutput);
		child.stderr?.on("data", onOutput);
		child.on("exit", () => {
			if (this.#running === running) this.#running = null;
		});

		const exited = new Promise<never>((_, reject) => {
			child.once("error", (error) => reject(new Error(`docling-serve could not start: ${error.message}`)));
			child.once("exit", (code, signal) => {
				const tail = lastLine(running.stderr);
				reject(new Error(`docling-serve stopped while starting (${signal ?? `exit ${code}`})${tail ? `: ${tail}` : ""}`));
			});
		});
		exited.catch(() => {});
		const deadline = Date.now() + READY_TIMEOUT_MS;
		try {
			for (;;) {
				const healthy = await Promise.race([
					running.client.health({ signal: AbortSignal.timeout(2_000) }).then(() => true, () => false),
					exited,
				]);
				if (healthy) break;
				if (Date.now() > deadline) throw new Error("docling-serve did not become ready in time");
				await Promise.race([new Promise((resolve) => setTimeout(resolve, 250)), exited]);
			}
		} catch (error) {
			this.#deps.killGroup(child, "SIGKILL");
			throw error;
		}
		if (generation !== this.#generation) {
			this.#deps.killGroup(child, "SIGKILL");
			throw new Error("docling-serve was stopped while starting");
		}
		this.#running = running;
		this.#plan = plan;
		return running;
	}
}

function samePlan(a: DoclingPlan, b: DoclingPlan): boolean {
	return a.serveBinary === b.serveBinary && a.modelsDir === b.modelsDir && a.preset === b.preset;
}

type DoclingGlobals = typeof globalThis & { __lhDoclingServer?: DoclingServer; __lhDoclingHooks?: boolean };

/** One server per process (Next dev reloads modules; the server must not double). */
export function doclingServer(): DoclingServer {
	const g = globalThis as DoclingGlobals;
	g.__lhDoclingServer ??= new DoclingServer();
	return g.__lhDoclingServer;
}

function installExitHooks(server: DoclingServer): void {
	const g = globalThis as DoclingGlobals;
	if (g.__lhDoclingHooks) return;
	g.__lhDoclingHooks = true;
	// Its own process group: nothing reaps it for us. "exit" admits only
	// synchronous work, and kill() is synchronous.
	process.once("exit", () => server.kill());
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		const onSignal = (): void => {
			server.kill();
			// Listening suppresses Node's default termination: re-raise when no
			// other handler wants the signal (the STT supervisor's rule).
			if (process.listenerCount(signal) === 1) {
				process.removeListener(signal, onSignal);
				process.kill(process.pid, signal);
			}
		};
		process.once(signal, onSignal);
	}
}
