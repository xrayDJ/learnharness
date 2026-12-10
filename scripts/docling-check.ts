/**
 * docling-check.ts — the Docling checks `scripts/local.sh setup` cannot do in
 * bash (docs/docling.md).
 *
 *   node scripts/docling-check.ts status <dataDir>
 *   node scripts/docling-check.ts write  <dataDir> <preset> <accelerator> <gpuTarget|-> <doclingServeVersion>
 *
 * It reuses the app's own `resolveDocling`, so setup accepts exactly what the
 * app will. `write` records runtime.json (the step setup does last) and then
 * reports the status. Needs no node_modules: setup runs it before `npm ci`.
 * Prints one JSON object on stdout. Exit 0 when `ok`, 1 when not (the JSON
 * names the reason), 64 on a usage error.
 */
import fs from "node:fs";
import path from "node:path";
import {
	DOCLING_PRESETS, doclingDeviceLabel, doclingModelsDir, doclingRuntimeDir, parseDoclingManifest, resolveDocling,
} from "../src/agent/docling/runtime.ts";

type Json = Record<string, unknown>;

function print(body: Json): never {
	process.stdout.write(`${JSON.stringify(body)}\n`);
	process.exit(body.ok === true ? 0 : 1);
}

function usage(): never {
	process.stderr.write("usage: docling-check.ts status <dataDir> | write <dataDir> <preset> <accelerator> <gpuTarget|-> <doclingServeVersion>\n");
	process.exit(64);
}

function status(dataDir: string): never {
	const base = { runtimeDir: doclingRuntimeDir(dataDir), modelsDir: doclingModelsDir(dataDir) };
	const resolution = resolveDocling({ dataDir, env: process.env });
	switch (resolution.kind) {
		case "ready":
			print({
				ok: true, kind: "ready", ...base,
				preset: resolution.plan.preset, label: resolution.plan.label, device: doclingDeviceLabel(resolution.plan),
			});
		case "disabled":
			print({ ok: false, kind: "disabled", ...base, reason: "LH_DOCLING=0 turns Docling off" });
		case "not-installed":
			print({ ok: false, kind: "not-installed", ...base, reason: "Docling is not installed" });
		case "unusable":
			print({ ok: false, kind: "unusable", ...base, reason: resolution.reason });
	}
}

function write(dataDir: string, preset: string, accelerator: string, gpuTarget: string, doclingServe: string): never {
	const text = `${JSON.stringify({ version: 1, preset, accelerator, gpuTarget: gpuTarget === "-" ? null : gpuTarget, doclingServe }, null, "\t")}\n`;
	const manifest = parseDoclingManifest(text);
	if (typeof manifest === "string") print({ ok: false, kind: "unusable", reason: manifest, presets: Object.keys(DOCLING_PRESETS) });
	const runtimeDir = doclingRuntimeDir(dataDir);
	fs.mkdirSync(runtimeDir, { recursive: true });
	const file = path.join(runtimeDir, "runtime.json");
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, text);
	fs.renameSync(temp, file);
	status(dataDir);
}

const [command, dataDir, ...rest] = process.argv.slice(2);
if (!dataDir) usage();
const resolved = path.resolve(dataDir);
if (command === "status" && rest.length === 0) status(resolved);
if (command === "write" && rest.length === 4) write(resolved, rest[0]!, rest[1]!, rest[2]!, rest[3]!);
usage();
