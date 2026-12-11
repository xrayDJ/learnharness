/**
 * The docling-serve lifecycle and the Docling reader (owner decisions,
 * 2026-12-10/11): one local server started on demand, offline, killed after
 * idle time or when a read is cancelled (docling-serve cannot cancel a task);
 * whole documents converted one at a time, saved by content hash, with
 * Docling's text dropped for pages on which nothing is drawn.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import type { DoclingClient } from "@docling/docling-client";
import { DoclingServer, doclingServerEnv } from "../src/agent/docling/server.ts";
import { builtinPagesNote, createDoclingReader, splitDoclingPages } from "../src/agent/docling/reader.ts";
import type { DoclingPlan } from "../src/agent/docling/runtime.ts";

const PLAN: DoclingPlan = {
	serveBinary: "/u/runtimes/docling/venv/bin/docling-serve",
	runtimeDir: "/u/runtimes/docling",
	modelsDir: "/u/models/docling",
	preset: "granite_docling_v2_500m",
	label: "Granite Docling V2 500M",
	accelerator: "rocm",
	gpuTarget: "gfx1151",
};

class FakeChild extends EventEmitter {
	pid = 4242;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	stdout = new PassThrough();
	stderr = new PassThrough();
	die(signal: NodeJS.Signals = "SIGTERM") {
		this.signalCode = signal;
		this.emit("exit", null, signal);
	}
}

function harness(options: { healthy?: () => boolean; idleMs?: number } = {}) {
	const spawned: Array<{ command: string; args: string[]; env: Record<string, string>; child: FakeChild }> = [];
	const kills: NodeJS.Signals[] = [];
	const server = new DoclingServer({
		spawn: ((command: string, args: string[], opts: { env: Record<string, string> }) => {
			const child = new FakeChild();
			spawned.push({ command, args, env: opts.env, child });
			return child as unknown as ChildProcess;
		}) as never,
		freePort: async () => 5123,
		createClient: () => ({
			health: async () => {
				if (options.healthy && !options.healthy()) throw new Error("not yet");
				return { status: "ok" };
			},
			close: async () => {},
		}) as unknown as DoclingClient,
		idleMs: options.idleMs ?? 60_000,
		killGroup: (child, signal) => {
			kills.push(signal);
			(child as unknown as FakeChild).die(signal);
		},
		exitHooks: false,
	});
	return { server, spawned, kills };
}

describe("doclingServerEnv", () => {
	it("runs offline on our weights, without the parent's library or Python paths", () => {
		const env = doclingServerEnv(PLAN, "key", {
			PATH: "/usr/bin", HOME: "/home/u", LD_LIBRARY_PATH: "/opt/rocm/lib", PYTHONPATH: "/x",
			HF_TOKEN: "secret", DOCLING_DEVICE: "cpu", UVICORN_HOST: "0.0.0.0",
		});
		assert.equal(env.PATH, "/usr/bin");
		assert.equal(env.HOME, "/home/u");
		for (const key of ["LD_LIBRARY_PATH", "PYTHONPATH", "HF_TOKEN", "DOCLING_DEVICE", "UVICORN_HOST"]) assert.equal(env[key], undefined, key);
		assert.equal(env.HF_HUB_OFFLINE, "1");
		assert.equal(env.USE_HUB_KERNELS, "NO");
		assert.equal(env.MIOPEN_FIND_MODE, "FAST");
		assert.equal(env.DOCLING_SERVE_API_KEY, "key");
		assert.equal(env.DOCLING_SERVE_ENABLE_UI, "false");
		assert.equal(env.DOCLING_SERVE_ENABLE_REMOTE_SERVICES, "false");
		assert.equal(env.DOCLING_SERVE_ARTIFACTS_PATH, "/u/models/docling");
		assert.equal(env.DOCLING_SERVE_ENG_LOC_NUM_WORKERS, "1");
		assert.equal(env.DOCLING_DEVICE, undefined, "the GPU setup saw is used");
		assert.equal(env.DOCLING_PERF_PAGE_BATCH_SIZE, "16", "500M reads 16 pages at once");
		assert.equal(doclingServerEnv({ ...PLAN, preset: "granite_docling_v2_2b", label: "Granite Docling V2 2B" }, "key", {}).DOCLING_PERF_PAGE_BATCH_SIZE, "4");
		const cpu = doclingServerEnv({ ...PLAN, accelerator: "cpu", gpuTarget: null }, "key", { OMP_NUM_THREADS: "99" }, 12);
		assert.equal(cpu.DOCLING_DEVICE, "cpu");
		assert.equal(cpu.DOCLING_PERF_PAGE_BATCH_SIZE, "4", "16 pages at once was never measured on a CPU");
		assert.equal(cpu.OMP_NUM_THREADS, "10", "two logical cores stay free");
		assert.equal(cpu.DOCLING_NUM_THREADS, "10");
		assert.equal(doclingServerEnv({ ...PLAN, accelerator: "cpu", gpuTarget: null }, "key", {}, 2).OMP_NUM_THREADS, "1");
		assert.equal(env.OMP_NUM_THREADS, undefined, "a GPU install leaves PyTorch's threads alone");
	});
});

describe("DoclingServer", () => {
	it("starts once on 127.0.0.1, reuses the running server, and stops after idle time", async () => {
		const { server, spawned, kills } = harness({ idleMs: 20 });
		await server.use(PLAN, undefined, async () => {});
		await server.use(PLAN, undefined, async () => {});
		assert.equal(spawned.length, 1);
		assert.deepEqual(spawned[0]!.args, ["run", "--host", "127.0.0.1", "--port", "5123"]);
		assert.equal(spawned[0]!.command, PLAN.serveBinary);
		assert.match(spawned[0]!.env.DOCLING_SERVE_API_KEY!, /^[\w-]{32}$/);
		assert.equal(server.running, true);
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(server.running, false);
		assert.deepEqual(kills, ["SIGTERM"]);
	});

	it("never stops while a read is running", async () => {
		const { server } = harness({ idleMs: 5 });
		await server.use(PLAN, undefined, async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
			assert.equal(server.running, true);
		});
	});

	it("reports the device docling-serve logs, and a start failure with its last line", async () => {
		const { server, spawned } = harness();
		await server.use(PLAN, undefined, async ({ device }) => {
			spawned[0]!.child.stderr.write("INFO: transformers_engine - Using device: cuda:0\n");
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(device(), "cuda:0");
		});

		const failing = harness({ healthy: () => false });
		const started = failing.server.use(PLAN, undefined, async () => {});
		await new Promise((resolve) => setImmediate(resolve));
		failing.spawned[0]!.child.stderr.write("ImportError: libamdhip64.so: cannot open\n");
		failing.spawned[0]!.child.die("SIGABRT");
		await assert.rejects(started, /stopped while starting \(SIGABRT\): ImportError: libamdhip64\.so/);
	});

	it("a different install (setup switched size) gets a fresh server", async () => {
		const { server, spawned } = harness();
		await server.use(PLAN, undefined, async () => {});
		await server.use({ ...PLAN, preset: "granite_docling_v2_2b", label: "Granite Docling V2 2B" }, undefined, async () => {});
		assert.equal(spawned.length, 2);
		assert.equal(spawned[0]!.child.signalCode, "SIGTERM");
	});
});

type Raw = { status: string; errors?: Array<{ error_message: string }>; document: { md_content: string } };

function fakeDocling(markdown: (call: number) => string, options: { gate?: Promise<void>; status?: string; raw?: Partial<Raw> } = {}) {
	const calls: Array<{ preset: unknown; range: unknown; bytes: number }> = [];
	let stops = 0;
	const client = {
		async submitBinary(source: { data: Uint8Array }, request: { options: { vlm_pipeline_preset: unknown; page_range: unknown } }) {
			calls.push({ preset: request.options.vlm_pipeline_preset, range: request.options.page_range, bytes: source.data.byteLength });
			return { taskId: `t${calls.length}` };
		},
		async waitForCompletion(_task: string, { signal }: { signal?: AbortSignal }) {
			if (options.gate) {
				await new Promise<void>((resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					void options.gate!.then(resolve);
				});
			}
			return { task_status: options.status ?? "success" };
		},
		async getRawResult() {
			return { status: "success", document: { md_content: markdown(calls.length) }, ...options.raw };
		},
	};
	const server = {
		use: async (_plan: DoclingPlan, _signal: AbortSignal | undefined, work: (s: { client: unknown; device: () => string | null }) => Promise<unknown>) =>
			work({ client, device: () => "cuda:0" }),
		stop: () => { stops += 1; },
	};
	return { server, calls, stops: () => stops };
}

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function cacheDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-docling-cache-"));
	roots.push(dir);
	return dir;
}

function reader(fake: ReturnType<typeof fakeDocling>, blank: number[] = [], dir = cacheDir()) {
	return createDoclingReader({
		resolve: () => ({ kind: "ready", plan: PLAN }),
		server: () => fake.server as never,
		blankPages: async () => new Set(blank),
		cacheDir: () => dir,
	});
}

const THREE_PAGES = "Page one\n\n<!-- lh-docling-page-break -->\n\n**Notes:**\n<!-- lh-docling-page-break -->\nPage $x^2$ three";

describe("Docling reader", () => {
	it("splits docling's Markdown on the page-break line, refusing a page-count mismatch", () => {
		assert.deepEqual(splitDoclingPages(THREE_PAGES, 3).map((page) => page.markdown), ["Page one", "**Notes:**", "Page $x^2$ three"]);
		assert.throws(() => splitDoclingPages(THREE_PAGES, 4), /returned 3 page\(s\) for a 4-page document/);
	});

	it("converts the whole document with the installed preset and blanks pages on which nothing is drawn", async () => {
		const fake = fakeDocling(() => THREE_PAGES);
		const result = await reader(fake, [2]).convertPdf(new Uint8Array([1, 2, 3]), { pageCount: 3 });
		assert.deepEqual(fake.calls, [{ preset: "granite_docling_v2_500m", range: [1, 3], bytes: 3 }]);
		assert.deepEqual(result.pages.map((page) => page.markdown), ["Page one", "", "Page $x^2$ three"]);
		assert.equal(result.model, "Granite Docling V2 500M");
		assert.equal(result.device, "cuda:0");
		assert.equal(result.cached, false);
	});

	it("saves the conversion by content hash, so the same PDF is instant the next time", async () => {
		const dir = cacheDir();
		const fake = fakeDocling(() => THREE_PAGES);
		await reader(fake, [], dir).convertPdf(new Uint8Array([7, 7]), { pageCount: 3 });
		const again = await reader(fake, [], dir).convertPdf(new Uint8Array([7, 7]), { pageCount: 3 });
		assert.equal(fake.calls.length, 1);
		assert.equal(again.cached, true);
		assert.equal(again.pages[2]!.markdown, "Page $x^2$ three");
		await reader(fake, [], dir).convertPdf(new Uint8Array([8]), { pageCount: 3 });
		assert.equal(fake.calls.length, 2, "different bytes convert again");
	});

	it("reports docling's own failure instead of returning partial text", async () => {
		await assert.rejects(reader(fakeDocling(() => "", { status: "failure" })).convertPdf(new Uint8Array([1]), { pageCount: 1 }), /Docling failed/);
		await assert.rejects(
			reader(fakeDocling(() => "", { raw: { status: "failure", errors: [{ error_message: "miopenStatusUnknownError" }] } })).convertPdf(new Uint8Array([1]), { pageCount: 1 }),
			/could not convert the document: miopenStatusUnknownError/,
		);
	});

	it("runs one conversion at a time; a read cancelled while queued never runs, and a cancelled conversion kills the server", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => { open = resolve; });
		const fake = fakeDocling(() => "One", { gate });
		const read = reader(fake);
		const first = new AbortController();
		const running = read.convertPdf(new Uint8Array([1]), { pageCount: 1, signal: first.signal });
		const queued = new AbortController();
		const waiting = read.convertPdf(new Uint8Array([2]), { pageCount: 1, signal: queued.signal });
		for (let i = 0; i < 100 && fake.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(fake.calls.length, 1, "the second waits for the first");
		queued.abort();
		await assert.rejects(waiting);
		first.abort();
		await assert.rejects(running);
		assert.equal(fake.stops(), 1, "the cancelled conversion's server is killed");
		assert.equal(fake.calls.length, 1, "the read cancelled while queued never ran");
		open();
		const after = await read.convertPdf(new Uint8Array([3]), { pageCount: 1 });
		assert.equal(after.pages[0]!.markdown, "One");
	});

	/** A server on which each page in `bad` breaks every conversion containing it, `bad.get(page)` times. */
	function flakyDocling(bad: Map<number, number>, options: { named?: boolean } = {}) {
		const ranges: Array<[number, number]> = [];
		const client = {
			async submitBinary(_source: unknown, request: { options: { page_range: [number, number] } }) {
				ranges.push(request.options.page_range);
				return { taskId: String(ranges.length - 1) };
			},
			async waitForCompletion() { return { task_status: "success" }; },
			async getRawResult(taskId: string) {
				const [from, to] = ranges[Number(taskId)]!;
				const broken = [...bad].filter(([page, left]) => page >= from && page <= to && left > 0);
				for (const [page, left] of broken) bad.set(page, left - 1);
				if (broken.length && !options.named) {
					return { status: "failure", errors: [{ error_message: "DoclangDeserializer failed: Invalid DocLang XML" }], document: { md_content: "" } };
				}
				// Like docling-serve: the failing pages are left out and named in the errors.
				const failing = new Set(broken.map(([page]) => page));
				const pages = Array.from({ length: to - from + 1 }, (_, i) => from + i).filter((page) => !failing.has(page)).map((page) => `Docling ${page}`);
				if (failing.size) {
					return {
						status: "partial_success",
						errors: [...failing].map((page) => ({ error_message: "DoclangDeserializer failed: Invalid DocLang XML", page_no: page })),
						document: { md_content: pages.join("\n<!-- lh-docling-page-break -->\n") },
					};
				}
				return { status: "success", document: { md_content: pages.join("\n<!-- lh-docling-page-break -->\n") } };
			},
		};
		const server = { use: async (_p: unknown, _s: unknown, work: (x: { client: unknown; device: () => string }) => unknown) => work({ client, device: () => "cuda:0" }), stop() {} };
		return { server, ranges };
	}
	const flakyReader = (fake: ReturnType<typeof flakyDocling>) => createDoclingReader({
		resolve: () => ({ kind: "ready", plan: PLAN }),
		server: () => fake.server as never,
		blankPages: async () => new Set(),
		builtinText: async () => new Map(Array.from({ length: 8 }, (_, i) => [i + 1, `builtin ${i + 1}`])),
		cacheDir,
	});

	it("keeps the pages a partial conversion returned and retries only the pages Docling named", async () => {
		const fake = flakyDocling(new Map([[3, 2], [6, 99]]), { named: true });
		const result = await flakyReader(fake).convertPdf(new Uint8Array([4]), { pageCount: 8 });
		assert.deepEqual(fake.ranges, [[1, 8], [3, 3], [3, 3], [6, 6], [6, 6]]);
		assert.deepEqual(result.pages.map((page) => page.markdown), ["Docling 1", "Docling 2", "Docling 3", "Docling 4", "Docling 5", "builtin 6", "Docling 7", "Docling 8"]);
		assert.deepEqual(result.builtinPages, [6]);
	});

	it("fails the whole read when every page fails, named or not", async () => {
		const fake = flakyDocling(new Map([[1, 99]]), { named: true });
		await assert.rejects(flakyReader(fake).convertPdf(new Uint8Array([5]), { pageCount: 1 }), /Invalid DocLang XML/);
		assert.equal(fake.ranges.length, 3);
	});

	it("halves a failing document that names no page until the bad page stands alone, keeping every half that converts", async () => {
		const fake = flakyDocling(new Map([[3, 3]]));
		const result = await flakyReader(fake).convertPdf(new Uint8Array([1]), { pageCount: 8 });
		assert.deepEqual(fake.ranges, [[1, 8], [1, 4], [1, 2], [3, 4], [3, 3], [4, 4], [5, 8]]);
		assert.deepEqual(result.pages.map((page) => page.markdown), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Docling ${n}`));
		assert.deepEqual(result.builtinPages, []);
	});

	it("gives a lone page three tries, then the built-in extraction's text, and names it", async () => {
		const fake = flakyDocling(new Map([[2, 99], [7, 99]]));
		const result = await flakyReader(fake).convertPdf(new Uint8Array([2]), { pageCount: 8 });
		assert.equal(fake.ranges.filter(([from, to]) => from === 2 && to === 2).length, 3);
		assert.equal(fake.ranges.filter(([from, to]) => from === 7 && to === 7).length, 3);
		assert.equal(result.pages[1]!.markdown, "builtin 2");
		assert.equal(result.pages[6]!.markdown, "builtin 7");
		assert.equal(result.pages[0]!.markdown, "Docling 1");
		assert.deepEqual(result.builtinPages, [2, 7]);
		assert.equal(builtinPagesNote(result.builtinPages), " Pages 2, 7 came from built-in extraction.");
		assert.equal(builtinPagesNote([2]), " Page 2 came from built-in extraction.");
	});

	it("fails the whole read when Docling fails on every page", async () => {
		const fake = flakyDocling(new Map([[1, 99], [2, 99]]));
		await assert.rejects(flakyReader(fake).convertPdf(new Uint8Array([3]), { pageCount: 2 }), /Invalid DocLang XML/);
	});

	it("refuses when Docling is not ready, naming why", async () => {
		const make = (resolution: Parameters<typeof createDoclingReader>[0] extends infer D ? D extends { resolve?: () => infer R } ? R : never : never) =>
			createDoclingReader({ resolve: () => resolution, cacheDir });
		await assert.rejects(make({ kind: "disabled" }).convertPdf(new Uint8Array([1]), { pageCount: 1 }), /turned off/);
		await assert.rejects(make({ kind: "not-installed", runtimeDir: "/x" }).convertPdf(new Uint8Array([1]), { pageCount: 1 }), /not installed/);
		await assert.rejects(make({ kind: "unusable", reason: "weights are missing" }).convertPdf(new Uint8Array([1]), { pageCount: 1 }), /not usable: weights are missing/);
	});
});
