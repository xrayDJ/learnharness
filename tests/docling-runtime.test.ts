/**
 * Docling's install resolution (owner decisions, 2026-12-10): setup writes the
 * runtime under <userData>/runtimes/docling and the weights under
 * <userData>/models/docling; the app only reads them and explains every
 * refusal. Also the blank-page rule (2026-12-11): a page is blank only when
 * nothing is drawn on it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { doclingDeviceLabel, doclingModelsDir, doclingRuntimeDir, parseDoclingManifest, resolveDocling } from "../src/agent/docling/runtime.ts";
import { blankPdfPages } from "../src/agent/docling/blank-pages.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const MANIFEST = { version: 1, preset: "granite_docling_v2_500m", accelerator: "rocm", gpuTarget: "gfx1151", doclingServe: "1.42.0" };

function userData(options: { manifest?: unknown; serve?: boolean; weights?: boolean } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-docling-"));
	roots.push(root);
	const dataDir = path.join(root, "data");
	fs.mkdirSync(dataDir);
	const runtime = doclingRuntimeDir(dataDir);
	if (options.manifest !== undefined) {
		fs.mkdirSync(runtime, { recursive: true });
		fs.writeFileSync(path.join(runtime, "runtime.json"), typeof options.manifest === "string" ? options.manifest : JSON.stringify(options.manifest));
	}
	if (options.serve) {
		fs.mkdirSync(path.join(runtime, "venv", "bin"), { recursive: true });
		fs.writeFileSync(path.join(runtime, "venv", "bin", "docling-serve"), "#!/bin/sh\n", { mode: 0o755 });
	}
	if (options.weights) {
		const weights = path.join(doclingModelsDir(dataDir), "ibm-granite--granite-docling-v2-500m");
		fs.mkdirSync(weights, { recursive: true });
		fs.writeFileSync(path.join(weights, "model.safetensors"), "x");
	}
	return { root, dataDir };
}

describe("resolveDocling", () => {
	it("lives beside the data folder, like the dictation runtime", () => {
		const { root, dataDir } = userData();
		assert.equal(doclingRuntimeDir(dataDir), path.join(root, "runtimes", "docling"));
		assert.equal(doclingModelsDir(dataDir), path.join(root, "models", "docling"));
	});

	it("is ready with the manifest, the server binary and the weights", () => {
		const { root, dataDir } = userData({ manifest: MANIFEST, serve: true, weights: true });
		const resolution = resolveDocling({ dataDir, env: {} });
		assert.equal(resolution.kind, "ready");
		if (resolution.kind !== "ready") return;
		assert.equal(resolution.plan.label, "Granite Docling V2 500M");
		assert.equal(resolution.plan.serveBinary, path.join(root, "runtimes", "docling", "venv", "bin", "docling-serve"));
		assert.equal(doclingDeviceLabel(resolution.plan), "GPU (ROCm gfx1151)");
	});

	it("LH_DOCLING=0 turns an install off", () => {
		const { dataDir } = userData({ manifest: MANIFEST, serve: true, weights: true });
		assert.equal(resolveDocling({ dataDir, env: { LH_DOCLING: "0" } }).kind, "disabled");
	});

	it("without a manifest, Docling is not installed", () => {
		const { dataDir } = userData({ serve: true, weights: true });
		assert.equal(resolveDocling({ dataDir, env: {} }).kind, "not-installed");
	});

	it("names what is missing or broken", () => {
		const cases: Array<[Parameters<typeof userData>[0], RegExp]> = [
			[{ manifest: "{", serve: true, weights: true }, /not valid JSON/],
			[{ manifest: { ...MANIFEST, preset: "granite_docling" }, serve: true, weights: true }, /unknown model/],
			[{ manifest: { ...MANIFEST, accelerator: "vulkan" }, serve: true, weights: true }, /unknown accelerator/],
			[{ manifest: MANIFEST, weights: true }, /docling-serve is missing/],
			[{ manifest: MANIFEST, serve: true }, /Granite Docling V2 500M weights are missing/],
		];
		for (const [options, reason] of cases) {
			const resolution = resolveDocling({ dataDir: userData(options).dataDir, env: {} });
			assert.equal(resolution.kind, "unusable");
			if (resolution.kind === "unusable") assert.match(resolution.reason, reason);
		}
	});

	it("parses every accelerator and labels its device", () => {
		for (const [accelerator, gpuTarget, label] of [["rocm", null, "GPU (ROCm)"], ["cuda", null, "GPU (CUDA)"], ["mps", null, "GPU (Apple)"], ["cpu", null, "CPU"]] as const) {
			const manifest = parseDoclingManifest(JSON.stringify({ ...MANIFEST, accelerator, gpuTarget }));
			assert.notEqual(typeof manifest, "string");
			if (typeof manifest !== "string") assert.equal(doclingDeviceLabel(manifest), label);
		}
		assert.match(String(parseDoclingManifest(JSON.stringify({ ...MANIFEST, gpuTarget: "../x" }))), /invalid GPU target/);
	});
});

describe("blankPdfPages", () => {
	it("blanks only pages on which nothing is drawn", async () => {
		const pdf = tinyPdf([
			{ runs: [{ text: "Visible text", x: 72, y: 700, size: 24 }] },
			{},
			{ rects: [{ x: 100, y: 100, width: 300, height: 200, rgb: [0, 0, 0] }] },
			{ image: true },
		]);
		const before = pdf.byteLength;
		const blank = await blankPdfPages(pdf);
		assert.deepEqual([...blank], [2]);
		assert.equal(pdf.byteLength, before, "the caller's bytes are never handed to pdfjs");
	});
});
