/**
 * local-stt-check.ts — the native checks `scripts/local.sh setup` cannot do in
 * bash (phase E of docs/local-stt-implementation-plan.md).
 *
 *   node scripts/local-stt-check.ts runtime  <dataDir>
 *   node scripts/local-stt-check.ts models   <dataDir>
 *   node scripts/local-stt-check.ts model    <dataDir> <file>
 *
 * It reuses the server's own policy (`runtime.ts`, `models.ts`, the bridge's
 * `bindingProbe`), so setup accepts exactly what the dictation child will.
 * Honors `LH_STT_RUNTIME_DIR` and `LH_STT_BACKEND` from the environment, as the
 * app does when launched from a shell with them exported.
 * Prints one JSON object on stdout. Exit 0 when `ok`, 1 when not (the JSON
 * names every reason), 64 on a usage error.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bindingProbe, dictationAsr, listModels, type ModelLoader } from "../src/server/stt/models.ts";
import { modelsDir, resolveRuntime, type SttRuntimePlan } from "../src/server/stt/runtime.ts";

type Json = Record<string, unknown>;

function print(body: Json): never {
	process.stdout.write(`${JSON.stringify(body)}\n`);
	process.exit(body.ok === true ? 0 : 1);
}

function usage(): never {
	process.stderr.write("usage: local-stt-check.ts runtime|models|model <dataDir> [file]\n");
	process.exit(64);
}

function reason(error: unknown): string {
	if (error instanceof Error) {
		const name = error.name && error.name !== "Error" ? `${error.name}: ` : "";
		return `${name}${error.message}`;
	}
	return String(error);
}

function resolve(dataDir: string, env: Record<string, string | undefined>) {
	const resolution = resolveRuntime({ env, dataDir });
	return {
		resolution,
		summary: {
			prefix: resolution.prefix,
			backend: resolution.plan?.backend ?? null,
			customArtifactDir: resolution.plan?.customArtifactDir ?? null,
			rejections: resolution.rejections,
		},
	};
}

/** Import the binding from the prefix, exactly as the child does. */
async function loader(plan: SttRuntimePlan): Promise<ModelLoader> {
	for (const [key, value] of Object.entries(plan.env)) {
		if (value) process.env[key] = value; // must precede the binding's dlopen
	}
	const binding = (await import(pathToFileURL(plan.bindingEntry).href)) as {
		initialize(): Promise<void>;
		TranscribeModel: ModelLoader;
	};
	await binding.initialize();
	return binding.TranscribeModel;
}

async function main(): Promise<void> {
	const [command, dataDirArg, target] = process.argv.slice(2);
	if (!command || !dataDirArg) usage();
	const dataDir = path.resolve(dataDirArg);

	if (command === "runtime") {
		const { resolution, summary } = resolve(dataDir, process.env);
		print({ ok: resolution.plan !== null, ...summary });
	}

	if (command !== "models" && command !== "model") usage();
	if (command === "model" && !target) usage();
	const { resolution, summary } = resolve(dataDir, process.env);
	if (!resolution.plan) {
		print({ ok: false, runtime: summary, reason: "no usable runtime; models cannot be checked without one" });
	}
	let probe;
	try {
		probe = bindingProbe(await loader(resolution.plan), resolution.plan.backend);
	} catch (error) {
		print({ ok: false, runtime: summary, reason: `the runtime failed to load: ${reason(error)}` });
	}

	if (command === "model") {
		if (!target) usage();
		const file = path.resolve(target);
		try {
			const facts = await probe(file);
			if (!dictationAsr(facts)) {
				print({ ok: false, path: file, ...facts, reason: `arch ${facts.arch} does not serve the asr role` });
			}
			print({ ok: true, path: file, mode: facts.streaming ? "streaming" : "offline", ...facts });
		} catch (error) {
			print({ ok: false, path: file, reason: reason(error) });
		}
	}

	const dir = modelsDir(dataDir);
	const models: Json[] = [];
	const rejections: Array<{ path: string; reason: string }> = [];
	for (const candidate of listModels(dir)) {
		try {
			const facts = await probe(candidate.path);
			if (dictationAsr(facts)) models.push({ ...candidate, ...facts, mode: facts.streaming ? "streaming" : "offline" });
			else rejections.push({ path: candidate.path, reason: `arch ${facts.arch} does not serve the asr role` });
		} catch (error) {
			rejections.push({ path: candidate.path, reason: reason(error) });
		}
	}
	print({ ok: true, dir, models, rejections });
}

await main();
