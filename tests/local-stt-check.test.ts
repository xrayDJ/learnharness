import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * `scripts/local-stt-check.ts` is what `scripts/local.sh setup` trusts to accept
 * a runtime or a model, so it must agree with the dictation child. It runs here
 * against the stub binding (`tests/fixtures/stt-stub-binding.mjs`), installed
 * into a throwaway prefix laid out exactly as `setup` installs the real one.
 */

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CHECK = path.join(ROOT, "scripts", "local-stt-check.ts");
const STUB = path.join(ROOT, "tests", "fixtures", "stt-stub-binding.mjs");

const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** `<root>/LearnHarness/{data,models,runtimes}`; the binding only when asked. */
function layout(options: { binding: boolean; models?: string[] }): { dataDir: string; models: string; root: string } {
	const root = mkdtempSync(path.join(tmpdir(), "lh-local-check-"));
	roots.push(root);
	const userData = path.join(root, "LearnHarness");
	const dataDir = path.join(userData, "data");
	const models = path.join(userData, "models");
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(models, { recursive: true });
	for (const name of options.models ?? []) writeFileSync(path.join(models, name), "stub");
	if (options.binding) {
		const dist = path.join(userData, "runtimes", "transcribe", "0.5.2", "node_modules", "transcribe-cpp", "dist");
		mkdirSync(dist, { recursive: true });
		writeFileSync(path.join(dist, "index.js"), `export * from ${JSON.stringify(pathToFileURL(STUB).href)};\n`);
	}
	return { dataDir, models, root };
}

function check(args: string[], env: Record<string, string> = {}): { status: number | null; body: Record<string, unknown> } {
	const clean = { ...process.env };
	for (const key of Object.keys(clean)) if (key.startsWith("LH_STT")) delete clean[key];
	const result = spawnSync(process.execPath, [CHECK, ...args], { env: { ...clean, ...env }, encoding: "utf8" });
	const line = result.stdout.trim();
	return { status: result.status, body: line ? JSON.parse(line) as Record<string, unknown> : {} };
}

describe("local-stt-check (setup's native checks)", () => {
	it("refuses a missing runtime and names setup", () => {
		const { dataDir } = layout({ binding: false });
		const { status, body } = check(["runtime", dataDir]);
		assert.equal(status, 1);
		assert.equal(body.ok, false);
		const rejections = body.rejections as Array<{ reason: string }>;
		assert.match(rejections.map((item) => item.reason).join("; "), /scripts\/local\.sh setup/);
	});

	it("accepts an installed binding beside the data directory", () => {
		const { dataDir, root } = layout({ binding: true });
		const { status, body } = check(["runtime", dataDir]);
		assert.equal(status, 0);
		assert.equal(body.ok, true);
		assert.equal(body.prefix, path.join(root, "LearnHarness", "runtimes", "transcribe", "0.5.2"));
		assert.equal(body.backend, "auto");
	});

	it("lists every ASR model in name order, streaming or offline, and explains the rest", () => {
		const { dataDir, models } = layout({ binding: true, models: ["a-offline.gguf", "b-vad.gguf", "nemotron-stub.gguf", "notes.txt"] });
		const { status, body } = check(["models", dataDir]);
		assert.equal(status, 0);
		assert.equal(body.dir, models);
		assert.deepEqual((body.models as Array<{ path: string }>).map((item) => item.path), [
			path.join(models, "a-offline.gguf"),
			path.join(models, "nemotron-stub.gguf"),
		]);
		const modes = (body.models as Array<{ mode: string }>).map((item) => item.mode);
		assert.deepEqual(modes, ["offline", "streaming"]);
		const rejections = body.rejections as Array<{ path: string; reason: string }>;
		assert.deepEqual(rejections.map((item) => path.basename(item.path)), ["b-vad.gguf"]);
		assert.match(rejections[0]!.reason, /^UnsupportedRole: /);
	});

	it("validates one model path, anywhere on disk", () => {
		const { dataDir, root } = layout({ binding: true });
		for (const name of ["nemotron-stub.gguf", "x-offline.gguf", "silero-vad.gguf"]) writeFileSync(path.join(root, name), "stub");

		const good = check(["model", dataDir, path.join(root, "nemotron-stub.gguf")]);
		assert.equal(good.status, 0);
		assert.equal(good.body.ok, true);
		assert.equal(good.body.path, path.join(root, "nemotron-stub.gguf"));
		assert.equal(good.body.variant, "nemotron-3.5-asr-streaming-0.6b");
		assert.equal(good.body.mode, "streaming");

		// A non-streaming model is a valid dictation model now: it decodes in windows.
		const offline = check(["model", dataDir, path.join(root, "x-offline.gguf")]);
		assert.equal(offline.status, 0);
		assert.equal(offline.body.ok, true);
		assert.equal(offline.body.mode, "offline");

		const vad = check(["model", dataDir, path.join(root, "silero-vad.gguf")]);
		assert.equal(vad.status, 1);
		assert.match(String(vad.body.reason), /^UnsupportedRole: /);
	});

	it("refuses to check a model without a runtime", () => {
		const { dataDir, root } = layout({ binding: false });
		writeFileSync(path.join(root, "nemotron-stub.gguf"), "stub");
		const { status, body } = check(["model", dataDir, path.join(root, "nemotron-stub.gguf")]);
		assert.equal(status, 1);
		assert.match(String(body.reason), /no usable runtime/);
	});

	it("exits 64 on a usage error", () => {
		assert.equal(check([]).status, 64);
		assert.equal(check(["model", "/tmp"]).status, 64);
		assert.equal(check(["bogus", "/tmp"]).status, 64);
		assert.equal(check(["runtime-dir", "/tmp", "/tmp"]).status, 64, "the custom-directory check is gone (decision 26)");
	});
});
