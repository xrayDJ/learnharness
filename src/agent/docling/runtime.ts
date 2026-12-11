import fs from "node:fs";
import path from "node:path";

/**
 * Where Docling comes from (owner decisions, 2026-12-10): an optional runtime
 * that `scripts/local.sh setup` installs beside the app's data, never
 * downloaded by the app itself. Nothing here starts a process: this module only
 * decides WHETHER Docling is usable and explains every refusal as a sentence.
 *
 *   <dirname(dataDir)>/runtimes/docling/
 *   ├── runtime.json        the manifest setup writes last (below)
 *   ├── venv/bin/docling-serve
 *   └── scratch/            docling-serve's scratch space
 *   <dirname(dataDir)>/models/docling/
 *   └── ibm-granite--granite-docling-v2-500m/   weights, as docling-tools lays them out
 *
 * `LH_DOCLING=0` turns Docling off without uninstalling it.
 */

/** pageBatchSize: pages the model reads at once (owner decision, 2026-12-12: 16 for
 *  500M, about 2.5x faster than docling's default 4 on a 15-page paper; 4 for 2B). */
export const DOCLING_PRESETS = {
	granite_docling_v2_500m: { label: "Granite Docling V2 500M", repo: "ibm-granite/granite-docling-v2-500m", pageBatchSize: 16 },
	granite_docling_v2_2b: { label: "Granite Docling V2 2B", repo: "ibm-granite/granite-docling-v2-2b", pageBatchSize: 4 },
} as const;
export type DoclingPreset = keyof typeof DOCLING_PRESETS;

export const DOCLING_ACCELERATORS = ["rocm", "cuda", "mps", "cpu"] as const;
export type DoclingAccelerator = (typeof DOCLING_ACCELERATORS)[number];

/** What setup recorded once the runtime and the weights were in place. */
export interface DoclingManifest {
	version: 1;
	preset: DoclingPreset;
	/** The torch build setup installed, and whether it saw the GPU at setup. */
	accelerator: DoclingAccelerator;
	/** The AMD GPU target the ROCm build was chosen for (e.g. gfx1151), else null. */
	gpuTarget: string | null;
	doclingServe: string;
}

export interface DoclingPlan {
	serveBinary: string;
	runtimeDir: string;
	modelsDir: string;
	preset: DoclingPreset;
	label: string;
	accelerator: DoclingAccelerator;
	gpuTarget: string | null;
}

export type DoclingResolution =
	| { kind: "ready"; plan: DoclingPlan }
	| { kind: "disabled" }
	| { kind: "not-installed"; runtimeDir: string }
	| { kind: "unusable"; reason: string };

export function doclingRuntimeDir(dataDir: string): string {
	return path.join(/* turbopackIgnore: true */ path.dirname(path.resolve(dataDir)), "runtimes", "docling");
}

export function doclingModelsDir(dataDir: string): string {
	return path.join(/* turbopackIgnore: true */ path.dirname(path.resolve(dataDir)), "models", "docling");
}

/** docling-tools stores a repo's snapshot as `<org>--<name>`. */
export function doclingWeightsDir(modelsDir: string, preset: DoclingPreset): string {
	return path.join(/* turbopackIgnore: true */ modelsDir, DOCLING_PRESETS[preset].repo.replace("/", "--"));
}

export function parseDoclingManifest(text: string): DoclingManifest | string {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return "runtime.json is not valid JSON";
	}
	if (!value || typeof value !== "object") return "runtime.json is not an object";
	const record = value as Record<string, unknown>;
	if (record.version !== 1) return "runtime.json has an unknown version";
	if (typeof record.preset !== "string" || !Object.hasOwn(DOCLING_PRESETS, record.preset)) return "runtime.json names an unknown model";
	if (typeof record.accelerator !== "string" || !(DOCLING_ACCELERATORS as readonly string[]).includes(record.accelerator)) {
		return "runtime.json names an unknown accelerator";
	}
	if (record.gpuTarget !== null && (typeof record.gpuTarget !== "string" || !/^gfx[0-9a-f]+$/.test(record.gpuTarget))) {
		return "runtime.json has an invalid GPU target";
	}
	if (typeof record.doclingServe !== "string" || !record.doclingServe) return "runtime.json has no docling-serve version";
	return {
		version: 1,
		preset: record.preset as DoclingPreset,
		accelerator: record.accelerator as DoclingAccelerator,
		gpuTarget: record.gpuTarget as string | null,
		doclingServe: record.doclingServe,
	};
}

export function resolveDocling(input: { dataDir: string; env: Record<string, string | undefined> }): DoclingResolution {
	if (input.env.LH_DOCLING === "0") return { kind: "disabled" };
	const runtimeDir = doclingRuntimeDir(input.dataDir);
	const manifestPath = path.join(/* turbopackIgnore: true */ runtimeDir, "runtime.json");
	let text: string;
	try {
		text = fs.readFileSync(manifestPath, "utf8");
	} catch {
		return { kind: "not-installed", runtimeDir };
	}
	const manifest = parseDoclingManifest(text);
	if (typeof manifest === "string") return { kind: "unusable", reason: manifest };
	const serveBinary = path.join(/* turbopackIgnore: true */ runtimeDir, "venv", "bin", "docling-serve");
	if (!isExecutable(serveBinary)) return { kind: "unusable", reason: `docling-serve is missing from ${path.dirname(serveBinary)}` };
	const modelsDir = doclingModelsDir(input.dataDir);
	const weights = doclingWeightsDir(modelsDir, manifest.preset);
	if (!hasFiles(weights)) return { kind: "unusable", reason: `the ${DOCLING_PRESETS[manifest.preset].label} weights are missing from ${weights}` };
	return {
		kind: "ready",
		plan: {
			serveBinary,
			runtimeDir,
			modelsDir,
			preset: manifest.preset,
			label: DOCLING_PRESETS[manifest.preset].label,
			accelerator: manifest.accelerator,
			gpuTarget: manifest.gpuTarget,
		},
	};
}

function isExecutable(file: string): boolean {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function hasFiles(dir: string): boolean {
	try {
		return fs.readdirSync(dir).length > 0;
	} catch {
		return false;
	}
}

/** The Settings label for the device setup recorded. */
export function doclingDeviceLabel(plan: Pick<DoclingPlan, "accelerator" | "gpuTarget">): string {
	switch (plan.accelerator) {
		case "rocm": return plan.gpuTarget ? `GPU (ROCm ${plan.gpuTarget})` : "GPU (ROCm)";
		case "cuda": return "GPU (CUDA)";
		case "mps": return "GPU (Apple)";
		default: return "CPU";
	}
}
