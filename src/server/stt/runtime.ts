import fs from "node:fs";
import path from "node:path";

/**
 * Where the dictation runtime comes from (decisions 4 and 5 in
 * `docs/local-stt-implementation-plan.md`): a self-contained npm prefix that
 * `scripts/local.sh setup` populates, optionally overridden by environment
 * variables. Nothing here loads native code — the bridge child imports the
 * binding and calls the library; this module only decides WHERE from and
 * explains every rejection, so a broken setup reads as a sentence instead of a
 * dlopen stack.
 *
 * Prefix shape (the layout `transcribe_init_backends` expects — backend modules
 * beside the library):
 *
 *   <dirname(dataDir)>/runtimes/transcribe/0.5.2/
 *   └── node_modules/
 *       ├── transcribe-cpp/                 the MIT binding (koffi FFI)
 *       └── @transcribe-cpp/<tuple>/        libtranscribe + ggml backends
 *
 * `LH_STT_RUNTIME_DIR` replaces the artifact directory (a self-built HIP/ROCm
 * provider, a hand-unpacked release tarball) through the binding's own
 * documented escape hatch, `TRANSCRIBE_LIBRARY`. `LH_STT_BACKEND` picks the
 * compute device passed to `TranscribeModel.load()`.
 */

/** Mirrors the binding's `Backend` union; duplicated because the binding is not
 *  a repository dependency — it lives in the runtime prefix, deliberately. */
export const STT_BACKENDS = ["auto", "cpu", "cpu_accel", "cuda", "rocm", "vulkan", "metal"] as const;
export type SttBackend = (typeof STT_BACKENDS)[number];

/** Library file name per platform — provider packages ship exactly these. */
const LIBRARY_FILE: Partial<Record<NodeJS.Platform, string>> = {
	linux: "libtranscribe.so",
	darwin: "libtranscribe.dylib",
	win32: "transcribe.dll",
};

export interface SttRejection {
	/** Which input was rejected: an environment variable or the default prefix. */
	source: "LH_STT_RUNTIME_DIR" | "LH_STT_BACKEND" | "runtime-prefix";
	path: string;
	reason: string;
}

export interface SttRuntimePlan {
	/** Absolute path of the binding entry to import (dist/index.js). */
	bindingEntry: string;
	/** Environment the child must apply BEFORE importing the binding. */
	env: { TRANSCRIBE_LIBRARY?: string };
	/** Compute device for `TranscribeModel.load({ backend })`. */
	backend: SttBackend;
	/** Artifact directory when a custom one was named; otherwise the binding
	 *  resolves its sibling provider (contract-validated) itself. */
	customArtifactDir: string | null;
	/** The directory the user is expected to populate when nothing is found. */
	prefix: string;
	/** Custom-directory candidates that were rejected, for the status route. */
	rejections: SttRejection[];
}

export interface SttRuntimeResolution {
	/** Null when nothing usable is installed; `rejections` then explains why. */
	plan: SttRuntimePlan | null;
	prefix: string;
	rejections: SttRejection[];
}

/** `<dirname(dataDir)>/runtimes/transcribe/0.5.2` — the installed prefix. */
export function runtimePrefix(dataDir: string): string {
	return path.join(/* turbopackIgnore: true */ path.dirname(path.resolve(dataDir)), "runtimes", "transcribe", "0.5.2");
}

/** `<dirname(dataDir)>/models` — where the user drops GGUFs (nothing downloads them). */
export function modelsDir(dataDir: string): string {
	return path.join(/* turbopackIgnore: true */ path.dirname(path.resolve(dataDir)), "models");
}

/** The binding entry inside a prefix. */
export function bindingEntry(prefix: string): string {
	return path.join(prefix, "node_modules", "transcribe-cpp", "dist", "index.js");
}

/** The library file a custom runtime directory must carry, per platform. */
export function libraryFile(platform: NodeJS.Platform): string | null {
	return LIBRARY_FILE[platform] ?? null;
}

export type BackendChoice = { backend: SttBackend } | { rejection: SttRejection };

export function parseBackend(raw: string | undefined): BackendChoice {
	const value = (raw ?? "").trim();
	if (!value) return { backend: "auto" };
	if ((STT_BACKENDS as readonly string[]).includes(value)) return { backend: value as SttBackend };
	return {
		rejection: {
			source: "LH_STT_BACKEND",
			path: value,
			reason: `unknown backend; expected one of ${STT_BACKENDS.join(", ")}`,
		},
	};
}

export interface ResolveRuntimeInput {
	env: Record<string, string | undefined>;
	dataDir: string;
	platform?: NodeJS.Platform;
	/** Injectable for tests; defaults to fs.existsSync. */
	exists?: (candidate: string) => boolean;
}

/**
 * Resolve the runtime plan. Precedence: a custom artifact directory
 * (`LH_STT_RUNTIME_DIR`) wins over the installed provider; the binding itself
 * always comes from the prefix, because that is what `setup` installs and where
 * the version pin lives. A missing binding is fatal with a named next step —
 * never a silent fallback to some other copy on disk.
 */
export function resolveRuntime(input: ResolveRuntimeInput): SttRuntimeResolution {
	const platform = input.platform ?? process.platform;
	const exists = input.exists ?? fs.existsSync;
	const prefix = runtimePrefix(input.dataDir);
	const rejections: SttRejection[] = [];

	const choice = parseBackend(input.env.LH_STT_BACKEND);
	// A bad backend must not hide the other reasons dictation is unavailable:
	// collect it and keep going, so the status route can report every problem.
	if ("rejection" in choice) rejections.push(choice.rejection);
	const backend = "backend" in choice ? choice.backend : null;

	let customArtifactDir: string | null = null;
	let customLibrary: string | null = null;
	const custom = input.env.LH_STT_RUNTIME_DIR?.trim();
	if (custom) {
		const dir = path.resolve(/* turbopackIgnore: true */ custom);
		const file = libraryFile(platform);
		if (!file) {
			rejections.push({
				source: "LH_STT_RUNTIME_DIR",
				path: dir,
				reason: `no known transcribe.cpp library name for platform ${platform}`,
			});
		} else {
			const library = path.join(/* turbopackIgnore: true */ dir, file);
			if (!exists(library)) {
				rejections.push({
					source: "LH_STT_RUNTIME_DIR",
					path: dir,
					reason: `${file} not found in that directory (backend modules must sit beside it)`,
				});
			} else {
				customArtifactDir = dir;
				customLibrary = library;
			}
		}
	}

	const entry = bindingEntry(prefix);
	if (!exists(entry)) {
		rejections.push({
			source: "runtime-prefix",
			path: entry,
			reason: `no transcribe-cpp binding installed; run scripts/local.sh setup (prefix: ${prefix})`,
		});
		return { plan: null, prefix, rejections };
	}
	// An unusable backend name is fatal even when the install is fine.
	if (backend === null) return { plan: null, prefix, rejections };

	const plan: SttRuntimePlan = {
		bindingEntry: entry,
		env: customLibrary ? { TRANSCRIBE_LIBRARY: customLibrary } : {},
		backend,
		customArtifactDir,
		prefix,
		rejections: [...rejections],
	};
	return { plan, prefix, rejections };
}

/** One line for the status route and the child's startup log. */
export function describeRuntime(plan: SttRuntimePlan): string {
	const artifact = plan.customArtifactDir ?? "provider resolved by the binding";
	return `transcribe-cpp binding at ${plan.bindingEntry}; backend ${plan.backend}; artifacts: ${artifact}`;
}
