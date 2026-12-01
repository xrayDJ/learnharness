import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PATHS } from "../config.ts";
import {
	bridgeEntry,
	createSttSupervisor,
	startSttSupervisor,
	stopSttSupervisor,
	type SttSupervisor,
} from "../src/server/stt/supervisor.ts";

/**
 * The supervisor's two jobs, pinned: never let a death reach the server, and
 * never hide why dictation is unavailable.
 *
 * Driven against `tests/fixtures/stt-fake-bridge.mjs`, which speaks the real
 * child's stdout protocol and can be made to die from a real SIGSEGV — the
 * native fault this whole child-process design exists for. No provider install
 * and no model are involved.
 */

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FIXTURE = path.join(ROOT, "tests", "fixtures", "stt-fake-bridge.mjs");

const cleanups: Array<() => void> = [];
const supervisors: SttSupervisor[] = [];

after(() => {
	for (const supervisor of supervisors) supervisor.stop();
	stopSttSupervisor();
	for (const cleanup of cleanups) cleanup();
});

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await delay(20);
	}
	assert.fail(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

/** A prefix shaped exactly like `scripts/local.sh setup` leaves one, so the
 *  supervisor's own runtime resolution — not a mock of it — decides to spawn. */
function installedRuntime(): { dataDir: string; prefix: string } {
	const root = mkdtempSync(path.join(tmpdir(), "lh-stt-supervisor-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const dataDir = path.join(root, "data");
	const prefix = path.join(root, "runtimes", "transcribe", "0.5.2");
	const entry = path.join(prefix, "node_modules", "transcribe-cpp", "dist", "index.js");
	mkdirSync(path.dirname(entry), { recursive: true });
	writeFileSync(entry, "// binding entry the supervisor only checks for\n");
	mkdirSync(dataDir, { recursive: true });
	return { dataDir, prefix };
}

interface Harness {
	supervisor: SttSupervisor;
	logs: string[];
	exit(): Promise<void>;
}

function harness(options: { mode?: string; dataDir: string; bridgePath?: string; marker?: string; pidFile?: string; planFile?: string }): Harness {
	const logs: string[] = [];
	const env: Record<string, string> = {};
	if (options.mode) env.LH_STT_TEST_MODE = options.mode;
	if (options.marker) env.LH_STT_TEST_MARKER = options.marker;
	if (options.pidFile) env.LH_STT_TEST_PID_FILE = options.pidFile;
	if (options.planFile) env.LH_STT_TEST_PLAN_FILE = options.planFile;
	const supervisor = createSttSupervisor({
		env,
		dataDir: options.dataDir,
		bridgePath: options.bridgePath ?? FIXTURE,
		log: (line) => logs.push(line),
	});
	supervisors.push(supervisor);
	return { supervisor, logs, exit: async () => { supervisor.stop(); await delay(50); } };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("dictation supervisor", () => {
	it("defaults the child entry to the real source file, not a bundled copy", () => {
		// Regression (found by booting the dev server): Turbopack rewrites the
		// URL of modules reached through instrumentation.ts to a hashed asset
		// under .next/dev/server/assets/, which node refuses to run as ESM.
		const entry = bridgeEntry();
		assert.equal(entry, path.join(PATHS.root, "src", "server", "stt", "bridge.ts"));
		assert.equal(existsSync(entry), true);
		// The child imports these as siblings; phase D must trace all five.
		for (const name of ["bridge.ts", "models.ts", "runtime.ts", "locales.ts", "text-commit.ts"]) {
			assert.equal(existsSync(path.join(path.dirname(entry), name)), true, `${name} missing beside the child entry`);
		}
	});

	it("reports the missing runtime and spawns nothing", () => {
		const dataDir = mkdtempSync(path.join(tmpdir(), "lh-stt-empty-"));
		cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
		// Empty env on purpose: a developer's own LH_STT_* must not leak in.
		const supervisor = createSttSupervisor({ env: {}, dataDir, bridgePath: FIXTURE, log: () => {} });
		supervisors.push(supervisor);
		supervisor.start();

		const status = supervisor.status();
		assert.equal(status.available, false);
		assert.match(String(status.error), /scripts\/local\.sh setup/);
		assert.equal(supervisor.spawnCount, 0);
		assert.deepEqual(status.rejections.map((item) => item.reason.length > 0), [true]);
	});

	it("names the signal of a crash and restarts exactly once", async () => {
		const { dataDir } = installedRuntime();
		const marker = path.join(dataDir, "crashed.once");
		const run = harness({ mode: "crash-once", marker, dataDir });
		run.supervisor.start();

		await waitFor("the crashed child to be replaced", () => run.supervisor.spawnCount === 2 && run.supervisor.status().available);
		assert.equal(run.supervisor.lastExit?.signal, "SIGSEGV");
		assert.equal(run.supervisor.lastExit?.code, null);
		assert.equal(existsSync(marker), true);
		assert.match(run.logs.join("\n"), /dictation runtime crashed: SIGSEGV/);
		// The replacement stays up: no second restart follows.
		await delay(500);
		assert.equal(run.supervisor.spawnCount, 2);
		assert.equal(run.supervisor.status().available, true);
	});

	it("does not restart a configuration error", async () => {
		const { dataDir } = installedRuntime();
		const run = harness({ mode: "config", dataDir });
		run.supervisor.start();

		await waitFor("the configuration exit", () => run.supervisor.lastExit !== null);
		assert.equal(run.supervisor.lastExit?.code, 2);
		const status = run.supervisor.status();
		assert.equal(status.available, false);
		assert.match(String(status.error), /no streaming ASR model/);
		// Well past the first backoff step: past it, still nothing.
		await delay(700);
		assert.equal(run.supervisor.spawnCount, 1);
	});

	it("reports a taken port as a foreign process instead of looping", async () => {
		const { dataDir } = installedRuntime();
		const run = harness({ mode: "listen", dataDir });
		run.supervisor.start();

		await waitFor("the listen failure", () => run.supervisor.lastExit !== null);
		assert.equal(run.supervisor.lastExit?.code, 3);
		assert.match(String(run.supervisor.status().error), /already in use/);
		await delay(700);
		assert.equal(run.supervisor.spawnCount, 1);
	});

	it("carries rejections, a refused language and a fault into the status body", async () => {
		const { dataDir } = installedRuntime();
		const run = harness({ mode: "events", dataDir });
		run.supervisor.start();

		await waitFor("the ready line", () => run.supervisor.status().available);
		const status = run.supervisor.status();
		assert.equal(status.error, null);
		assert.equal(status.model?.path, "/models/fake.gguf");
		assert.equal(status.model?.streaming, true);
		assert.equal(status.backend, "Vulkan0");
		assert.equal(status.device?.name, "Fake GPU");
		assert.deepEqual(status.rejections, [{
			path: "/models/silero-vad.gguf",
			reason: "arch silero_vad serves roles [vad] and streaming is off; dictation needs a streaming ASR model",
		}]);
		assert.deepEqual(status.languageRefused, { language: "af", reason: "the model does not advertise language af" });
		assert.match(String(status.fault?.reason), /native feed failed/);
	});

	it("hands the child a plan the real bridge accepts", async () => {
		// The seam between the two halves: the supervisor builds `LH_STT_PLAN`
		// and the child parses it with its own `planFromEnvironment`. Feeding
		// the recorded string to that reader is what keeps them from drifting.
		const { dataDir, prefix } = installedRuntime();
		const planFile = path.join(dataDir, "child-plan.json");
		const run = harness({ mode: "ready", dataDir, planFile });
		run.supervisor.start();
		await waitFor("the plan handover", () => run.supervisor.status().available && existsSync(planFile));

		const { planFromEnvironment } = await import("../src/server/stt/bridge.ts");
		const plan = planFromEnvironment({ LH_STT_PLAN: readFileSync(planFile, "utf8") });
		assert.equal(plan.bindingEntry, path.join(prefix, "node_modules", "transcribe-cpp", "dist", "index.js"));
		assert.equal(plan.modelsDir, path.join(path.dirname(dataDir), "models"));
		assert.equal(plan.backend, "auto");
		assert.equal(plan.modelOverride, null);
		// No port in the plan: the child keeps its own (decision 2).
		assert.equal(plan.port, 8765);
	});

	it("passes a custom runtime directory through as TRANSCRIBE_LIBRARY", async () => {
		const { dataDir } = installedRuntime();
		const custom = mkdtempSync(path.join(tmpdir(), "lh-stt-custom-"));
		cleanups.push(() => rmSync(custom, { recursive: true, force: true }));
		writeFileSync(path.join(custom, "libtranscribe.so"), "not a library: the child would fail to load it");
		const planFile = path.join(dataDir, "child-plan.json");
		const logs: string[] = [];
		const supervisor = createSttSupervisor({
			env: {
				LH_STT_TEST_MODE: "ready",
				LH_STT_TEST_PLAN_FILE: planFile,
				LH_STT_RUNTIME_DIR: custom,
				LH_STT_BACKEND: "vulkan",
				LH_STT_MODEL: "/models/chosen.gguf",
			},
			dataDir,
			bridgePath: FIXTURE,
			log: (line) => logs.push(line),
		});
		supervisors.push(supervisor);
		supervisor.start();
		await waitFor("the plan handover", () => existsSync(planFile));

		const { planFromEnvironment } = await import("../src/server/stt/bridge.ts");
		const plan = planFromEnvironment({ LH_STT_PLAN: readFileSync(planFile, "utf8") });
		assert.equal(plan.env.TRANSCRIBE_LIBRARY, path.join(custom, "libtranscribe.so"));
		assert.equal(plan.backend, "vulkan");
		assert.equal(plan.modelOverride, "/models/chosen.gguf");
	});

	it("kills the child on stop and does not restart it", async () => {
		const { dataDir } = installedRuntime();
		const pidFile = path.join(dataDir, "child.pid");
		const run = harness({ mode: "ready", pidFile, dataDir });
		run.supervisor.start();

		await waitFor("the ready line", () => run.supervisor.status().available && existsSync(pidFile));
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.equal(alive(pid), true);

		run.supervisor.stop();
		await waitFor("the child to exit", () => !alive(pid));
		await delay(500);
		assert.equal(run.supervisor.spawnCount, 1);
		assert.equal(run.supervisor.status().available, false);
	});

	it("keeps the server up while a child that cannot load is retried, and names why", async () => {
		// A packaging mistake (an untraced entry file) looks like this: node
		// refuses the script and exits 1 with the answer on stderr. The server
		// must survive it and the status body must carry that answer.
		const { dataDir } = installedRuntime();
		const run = harness({ dataDir, bridgePath: path.join(dataDir, "missing-bridge.ts") });
		run.supervisor.start();

		await waitFor("the first failed load", () => run.supervisor.lastExit !== null);
		const status = run.supervisor.status();
		assert.equal(status.available, false);
		assert.match(String(status.error), /exited with code 1/);
		assert.match(String(status.error), /Cannot find module|ERR_MODULE_NOT_FOUND/);
		assert.match(run.logs.join("\n"), /runtime stderr:/);
		// It is retried like any crash (capped backoff), not swallowed.
		await waitFor("a second attempt", () => run.supervisor.spawnCount >= 2, 4_000);
		run.supervisor.stop();
		const afterStop = run.supervisor.spawnCount;
		await delay(400);
		assert.equal(run.supervisor.spawnCount, afterStop);
	});
});

describe("GET /api/dictation/status", () => {
	it("serves the running supervisor's body", async () => {
		const { dataDir } = installedRuntime();
		const supervisor = startSttSupervisor({
			env: { LH_STT_TEST_MODE: "events" },
			dataDir,
			bridgePath: FIXTURE,
			log: () => {},
		});
		supervisors.push(supervisor);
		await waitFor("the ready line", () => supervisor.status().available);

		const { GET } = await import("../app/api/dictation/status/route.ts");
		const response = await GET();
		assert.equal(response.status, 200);
		const body = await response.json() as Record<string, unknown>;
		assert.deepEqual(Object.keys(body).sort(), [
			"available", "backend", "device", "error", "fault", "languageRefused", "model", "rejections",
		]);
		assert.equal(body.available, true);
		assert.equal(body.backend, "Vulkan0");
		assert.deepEqual(body.device, { name: "Fake GPU", description: "test device" });
		stopSttSupervisor();
	});

	it("reports a stopped supervisor as unavailable, never as an error", async () => {
		stopSttSupervisor();
		const { GET } = await import("../app/api/dictation/status/route.ts");
		const response = await GET();
		assert.equal(response.status, 200);
		const body = await response.json() as Record<string, unknown>;
		assert.equal(body.available, false);
		assert.match(String(body.error), /supervisor is not running/);
		assert.equal(body.model, null);
	});
});
