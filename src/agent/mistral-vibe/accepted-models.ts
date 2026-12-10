import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { externalCliEnv } from "../../core/auth-env.ts";
import { resolveVibeInstallation } from "./installation.ts";

/** A model name no catalog uses: Vibe refuses it before any model call and lists what it accepts. */
export const PROBE_MODEL = "__learnharness_model_probe__";
const PROBE_TIMEOUT_MS = 20_000;

/**
 * Parses export.json of a refused `--model`: `Unknown model: X. Available: a, b, c`.
 * Returns null for anything else, so a changed message never empties the list.
 */
export function parseAcceptedModels(exportText: string): string[] | null {
	let raw: unknown;
	try { raw = JSON.parse(exportText); } catch { return null; }
	const record = raw as { outcome?: unknown; error?: { message?: unknown } | null } | null;
	if (record?.outcome !== "usage_error" || typeof record.error?.message !== "string") return null;
	const match = /^Unknown model: .*?\. Available: (.+)$/s.exec(record.error.message.trim());
	if (!match) return null;
	const names = match[1]!.split(",").map((name) => name.trim()).filter(Boolean);
	return names.length > 0 ? names : null;
}

export type ProbeAcceptedModels = () => Promise<string[] | null>;

/** Runs `vibe -p x --model <probe>` in an empty directory with project context, logging and updates off. */
export const probeAcceptedModels: ProbeAcceptedModels = async () => {
	const { binary, status } = await resolveVibeInstallation();
	if (!binary || status.state !== "meets-minimum") return null;
	const cwd = await mkdtemp(join(tmpdir(), "learnharness-mistral-vibe-probe-"));
	try {
		const outputDir = join(cwd, "output");
		await new Promise<void>((resolve) => {
			execFile(binary, ["-p", "x", "--model", PROBE_MODEL, "--output", "streaming", "--output-dir", outputDir], {
				cwd,
				env: {
					...externalCliEnv(),
					VIBE_INCLUDE_PROJECT_CONTEXT: "false",
					VIBE_SESSION_LOGGING__ENABLED: "false",
					VIBE_ENABLE_UPDATE_CHECKS: "false",
					VIBE_ENABLE_AUTO_UPDATE: "false",
				},
				windowsHide: true, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 65_536,
			}, () => resolve());
		});
		return parseAcceptedModels(await readFile(join(outputDir, "export.json"), "utf8"));
	} catch {
		return null;
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
};

type AcceptedState = { catalogKey: string; names: ReadonlySet<string> };

/** What Vibe accepted for one catalog-file version. Unknown until a probe succeeds. */
export class AcceptedModels {
	private state: AcceptedState | undefined;
	private inflight: { catalogKey: string; promise: Promise<void> } | undefined;

	constructor(private readonly probe: ProbeAcceptedModels = probeAcceptedModels) {}

	/** Accepted names for this catalog version, or undefined while unknown. */
	get(catalogKey: string): ReadonlySet<string> | undefined {
		return this.state?.catalogKey === catalogKey ? this.state.names : undefined;
	}

	/** Starts a probe unless one for this catalog version is known or running. */
	ensure(catalogKey: string): void {
		if (this.get(catalogKey) || this.inflight?.catalogKey === catalogKey) return;
		void this.refresh(catalogKey);
	}

	/** Probes now; a failed probe keeps the last known answer. */
	refresh(catalogKey: string): Promise<void> {
		if (this.inflight?.catalogKey === catalogKey) return this.inflight.promise;
		const promise = this.probe().then((names) => {
			if (names) this.state = { catalogKey, names: new Set(names) };
		}, () => {}).finally(() => {
			if (this.inflight?.promise === promise) this.inflight = undefined;
		});
		this.inflight = { catalogKey, promise };
		return promise;
	}
}
