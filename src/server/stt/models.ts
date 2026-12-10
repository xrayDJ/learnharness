import fs from "node:fs";
import path from "node:path";

/**
 * Model discovery for dictation (decision 3 in
 * `docs/local-stt-implementation-plan.md`). Models are user-supplied plain
 * GGUFs — nothing here downloads one. The scan is pure filesystem work; the
 * facts a file reports (roles, streaming) require the native library, so the
 * caller injects a probe. That keeps this module testable without a runtime and
 * keeps the "skip what cannot stream" policy in one place.
 *
 * The probe is authoritative on purpose: the 0.5.2 build rejects a non-ASR
 * architecture (`silero_vad` throws `UnsupportedRole` while reading
 * capabilities), so a scan that loads every candidate must treat a failure as
 * "not a dictation model", never as a reason to abort the whole scan.
 */

export interface ModelFile {
	path: string;
	file: string;
	sizeBytes: number;
}

/** What a loaded model reports about itself, reduced to what ranking needs. */
export interface ModelFacts {
	arch: string;
	variant: string;
	roles: readonly string[];
	streaming: boolean;
}

export type ModelProbe = (file: string) => Promise<ModelFacts>;

export interface ModelRejection {
	path: string;
	reason: string;
}

export interface ModelSelection {
	/** The chosen model, or null with every candidate explained in `rejections`. */
	model: (ModelFile & ModelFacts) | null;
	rejections: ModelRejection[];
	/** True when `LH_STT_MODEL` chose the model instead of the scan. */
	fromOverride: boolean;
}

/** The slice of a loaded transcribe-cpp model the probe reads. */
export interface ProbedModel {
	arch: string;
	variant: string;
	roles: readonly string[];
	capabilities: { supportsStreaming: boolean };
	dispose(): void;
}

/** `TranscribeModel` from the binding, reduced to what probing needs. */
export interface ModelLoader {
	load(file: string, options: { backend: string }): Promise<ProbedModel>;
}

/**
 * The one probe the bridge and `scripts/local-stt-check.ts` share: load, read
 * the facts, dispose. The binding is passed in, so this module stays free of
 * native imports.
 */
export function bindingProbe(loader: ModelLoader, backend: string): ModelProbe {
	return async (file) => {
		const handle = await loader.load(file, { backend });
		try {
			return {
				arch: handle.arch,
				variant: handle.variant,
				roles: handle.roles,
				streaming: handle.capabilities.supportsStreaming,
			};
		} finally {
			handle.dispose();
		}
	};
}

/** Any ASR model dictates: a streaming one commits while recording, an offline
 *  one is decoded in windows as they fill (see bridge.ts). `streaming` is a
 *  decode-path fact, not an eligibility rule. */
export function dictationAsr(facts: ModelFacts): boolean {
	return facts.roles.includes("asr");
}

function describe(facts: ModelFacts): string {
	const roles = facts.roles.length > 0 ? facts.roles.join(", ") : "none";
	return `arch ${facts.arch} serves roles [${roles}] and streaming is ${facts.streaming ? "on" : "off"}; dictation needs an ASR model`;
}

export interface ListModelsOptions {
	readdir?: (dir: string) => string[];
	stat?: (file: string) => { size: number; isFile: boolean };
}

/** Every regular `.gguf` file in `dir`, sorted by file name for determinism. */
export function listModels(dir: string, options: ListModelsOptions = {}): ModelFile[] {
	const readdir = options.readdir ?? ((value: string) => fs.readdirSync(value));
	const stat = options.stat ?? ((value: string) => {
		const stats = fs.statSync(value);
		return { size: stats.size, isFile: stats.isFile() };
	});
	let names: string[];
	try {
		names = readdir(dir);
	} catch {
		return [];
	}
	return names
		.filter((name) => name.toLowerCase().endsWith(".gguf") && !name.startsWith("."))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		.flatMap((name) => {
			const file = path.join(dir, name);
			try {
				const stats = stat(file);
				// A directory can carry any name: only real files are models.
				return stats.isFile ? [{ file: name, path: file, sizeBytes: stats.size }] : [];
			} catch {
				return [];
			}
		});
}

export interface SelectModelInput extends ListModelsOptions {
	dir: string;
	/** `LH_STT_MODEL` — wins over the scan; an unusable override is an error. */
	override?: string;
	probe: ModelProbe;
	exists?: (file: string) => boolean;
}

/**
 * Pick one dictation model: the override when given, else the first file that
 * reports an `asr` role in name order — streaming or offline, deliberately with
 * no preference between them (owner decision: a name change is the only thing
 * that flips the pick, so `LH_STT_MODEL` is how you pin one). Rejections are
 * collected, never thrown — a directory holding a VAD or an unusable model still
 * yields a usable sentence for the status route.
 */
export async function selectModel(input: SelectModelInput): Promise<ModelSelection> {
	const exists = input.exists ?? fs.existsSync;
	const rejections: ModelRejection[] = [];
	const override = input.override?.trim();

	if (override) {
		const file = path.resolve(override);
		if (!exists(file)) {
			return {
				model: null,
				fromOverride: true,
				rejections: [{ path: file, reason: "LH_STT_MODEL points at a file that does not exist" }],
			};
		}
		const sizeBytes = listSize(input, file);
		try {
			const facts = await input.probe(file);
			if (!dictationAsr(facts)) {
				return { model: null, fromOverride: true, rejections: [{ path: file, reason: describe(facts) }] };
			}
			return { model: { file: path.basename(file), path: file, sizeBytes, ...facts }, fromOverride: true, rejections };
		} catch (error) {
			return { model: null, fromOverride: true, rejections: [{ path: file, reason: probeFailure(error) }] };
		}
	}

	const candidates = listModels(input.dir, input);
	if (candidates.length === 0) {
		rejections.push({
			path: input.dir,
			reason: "no .gguf files found; drop a model there (models are never downloaded automatically)",
		});
		return { model: null, fromOverride: false, rejections };
	}

	for (const candidate of candidates) {
		try {
			const facts = await input.probe(candidate.path);
			if (!dictationAsr(facts)) {
				rejections.push({ path: candidate.path, reason: describe(facts) });
				continue;
			}
			return { model: { ...candidate, ...facts }, fromOverride: false, rejections };
		} catch (error) {
			rejections.push({ path: candidate.path, reason: probeFailure(error) });
		}
	}
	return { model: null, fromOverride: false, rejections };
}

function listSize(input: ListModelsOptions, file: string): number {
	const stat = input.stat ?? ((value: string) => {
		const stats = fs.statSync(value);
		return { size: stats.size, isFile: stats.isFile() };
	});
	try {
		return stat(file).size;
	} catch {
		return 0;
	}
}

/** A probe failure is data, not an exception: name it and move on. */
function probeFailure(error: unknown): string {
	if (error instanceof Error) {
		const name = error.name && error.name !== "Error" ? `${error.name}: ` : "";
		return `${name}${error.message}`;
	}
	return String(error);
}
