import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
	bindingEntry,
	describeRuntime,
	libraryFile,
	modelsDir,
	parseBackend,
	resolveRuntime,
	runtimePrefix,
	STT_BACKENDS,
} from "../src/server/stt/runtime.ts";

const DATA = "/home/learner/.config/LearnHarness/data";
const PREFIX = path.join("/home/learner/.config/LearnHarness", "runtimes", "transcribe", "0.5.2");
const ENTRY = path.join(PREFIX, "node_modules", "transcribe-cpp", "dist", "index.js");

/** Existence over a fixed set of paths, so the tests touch no filesystem. */
const present = (...paths: string[]) => {
	const set = new Set(paths);
	return (candidate: string) => set.has(candidate);
};

describe("dictation runtime resolution", () => {
	it("derives the prefix, models directory and binding entry from the data dir", () => {
		assert.equal(runtimePrefix(DATA), PREFIX);
		assert.equal(modelsDir(DATA), "/home/learner/.config/LearnHarness/models");
		assert.equal(bindingEntry(PREFIX), ENTRY);
		// LH_DATA_DIR may arrive relative or with a trailing slash.
		assert.equal(runtimePrefix("data/"), path.join(path.resolve("."), "runtimes", "transcribe", "0.5.2"));
	});

	it("plans the installed provider when the binding is present", () => {
		const { plan } = resolveRuntime({ env: {}, dataDir: DATA, platform: "linux", exists: present(ENTRY) });
		assert.ok(plan);
		assert.equal(plan.bindingEntry, ENTRY);
		assert.equal(plan.backend, "auto");
		assert.equal(plan.customArtifactDir, null);
		// No override: the binding resolves its sibling provider, contract included.
		assert.deepEqual(plan.env, {});
		assert.match(describeRuntime(plan), /backend auto/);
		assert.match(describeRuntime(plan), /provider resolved by the binding/);
	});

	it("honours LH_STT_BACKEND and refuses an unknown one with the allowed list", () => {
		for (const backend of STT_BACKENDS) {
			const { plan } = resolveRuntime({
				env: { LH_STT_BACKEND: backend },
				dataDir: DATA,
				platform: "linux",
				exists: present(ENTRY),
			});
			assert.equal(plan?.backend, backend);
		}
		const { plan, rejections } = resolveRuntime({
			env: { LH_STT_BACKEND: "hip" },
			dataDir: DATA,
			platform: "linux",
			exists: present(ENTRY),
		});
		assert.equal(plan, null);
		assert.equal(rejections.length, 1);
		assert.equal(rejections[0]?.source, "LH_STT_BACKEND");
		assert.match(rejections[0]?.reason ?? "", /expected one of auto, cpu, cpu_accel, cuda, rocm, vulkan, metal/);
	});

	it("names the guided installer when no binding is installed", () => {
		const { plan, prefix, rejections } = resolveRuntime({
			env: {},
			dataDir: DATA,
			platform: "linux",
			exists: present(),
		});
		assert.equal(plan, null);
		assert.equal(prefix, PREFIX);
		assert.equal(rejections.length, 1);
		assert.equal(rejections[0]?.path, ENTRY);
		assert.match(rejections[0]?.reason ?? "", /scripts\/local\.sh setup/);
	});

	it("points the binding at a custom runtime directory through TRANSCRIBE_LIBRARY", () => {
		const custom = "/opt/transcribe-cpp-hip";
		const library = path.join(custom, "libtranscribe.so");
		const { plan, rejections } = resolveRuntime({
			env: { LH_STT_RUNTIME_DIR: custom, LH_STT_BACKEND: "rocm" },
			dataDir: DATA,
			platform: "linux",
			exists: present(ENTRY, library),
		});
		assert.ok(plan);
		assert.deepEqual(rejections, []);
		assert.equal(plan.customArtifactDir, custom);
		assert.equal(plan.backend, "rocm");
		assert.equal(plan.env.TRANSCRIBE_LIBRARY, library);
		assert.match(describeRuntime(plan), /\/opt\/transcribe-cpp-hip/);
	});

	it("treats an unusable custom directory as a rejection while keeping the provider", () => {
		const { plan, rejections } = resolveRuntime({
			env: { LH_STT_RUNTIME_DIR: "/opt/empty" },
			dataDir: DATA,
			platform: "linux",
			exists: present(ENTRY),
		});
		assert.ok(plan);
		assert.equal(plan.customArtifactDir, null);
		assert.deepEqual(plan.env, {});
		assert.equal(rejections.length, 1);
		assert.equal(rejections[0]?.source, "LH_STT_RUNTIME_DIR");
		assert.match(rejections[0]?.reason ?? "", /libtranscribe\.so not found/);
	});

	it("uses the platform's own library name and refuses platforms it does not know", () => {
		assert.equal(libraryFile("darwin"), "libtranscribe.dylib");
		assert.equal(libraryFile("win32"), "transcribe.dll");
		assert.equal(libraryFile("linux"), "libtranscribe.so");
		assert.equal(libraryFile("aix"), null);

		const macLibrary = "/opt/stt/libtranscribe.dylib";
		const mac = resolveRuntime({
			env: { LH_STT_RUNTIME_DIR: "/opt/stt" },
			dataDir: DATA,
			platform: "darwin",
			exists: present(ENTRY, macLibrary),
		});
		assert.equal(mac.plan?.env.TRANSCRIBE_LIBRARY, macLibrary);

		const unknown = resolveRuntime({
			env: { LH_STT_RUNTIME_DIR: "/opt/stt" },
			dataDir: DATA,
			platform: "aix",
			exists: present(ENTRY),
		});
		assert.ok(unknown.plan);
		assert.match(unknown.rejections[0]?.reason ?? "", /no known transcribe\.cpp library name for platform aix/);
	});

	it("reports every rejection it accumulated when the binding is missing too", () => {
		const { plan, rejections } = resolveRuntime({
			env: { LH_STT_RUNTIME_DIR: "/opt/empty" },
			dataDir: DATA,
			platform: "linux",
			exists: present(),
		});
		assert.equal(plan, null);
		assert.deepEqual(rejections.map((item) => item.source), ["LH_STT_RUNTIME_DIR", "runtime-prefix"]);
	});

	it("reports a bad backend together with the other reasons, not instead of them", () => {
		const { plan, rejections } = resolveRuntime({
			env: { LH_STT_BACKEND: "hip", LH_STT_RUNTIME_DIR: "/opt/empty" },
			dataDir: DATA,
			platform: "linux",
			exists: present(),
		});
		assert.equal(plan, null);
		assert.deepEqual(
			rejections.map((item) => item.source),
			["LH_STT_BACKEND", "LH_STT_RUNTIME_DIR", "runtime-prefix"],
		);
	});

	it("refuses a bad backend even when the installation itself is fine", () => {
		const { plan, rejections } = resolveRuntime({
			env: { LH_STT_BACKEND: "hip" },
			dataDir: DATA,
			platform: "linux",
			exists: present(ENTRY),
		});
		assert.equal(plan, null);
		assert.deepEqual(rejections.map((item) => item.source), ["LH_STT_BACKEND"]);
	});

	it("parses backends without inventing one", () => {
		assert.deepEqual(parseBackend(undefined), { backend: "auto" });
		assert.deepEqual(parseBackend("  "), { backend: "auto" });
		assert.deepEqual(parseBackend(" cpu "), { backend: "cpu" });
		const invalid = parseBackend("gpu");
		assert.ok("rejection" in invalid);
	});
});
