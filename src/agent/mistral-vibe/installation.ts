import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { MISTRAL_VIBE_MINIMUM_VERSION, type MistralVibeStatus } from "../../core/contracts/mistral-vibe.ts";
import { getVibeBinaryCandidates } from "./binary.ts";
import type { VibeCatalog } from "./catalog.ts";

export type ReadVibeVersion = (binary: string) => Promise<string>;
export type FindVibeBinaries = () => string | Iterable<string> | null;

/** No shell, auth command, model call, or credential inspection. */
export const readVibeVersion: ReadVibeVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["--version"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

type InstallationStatus = Omit<MistralVibeStatus, "catalog" | "modelCount" | "trust">;

export interface VibeInstallationResolution {
	binary: string | null;
	status: InstallationStatus;
}

const minimumVersion = MISTRAL_VIBE_MINIMUM_VERSION;
const minimumParts = minimumVersion.split(".").map(Number);

function compareVersionParts(left: number[], right: number[]): number {
	const differing = left.findIndex((part, index) => part !== right[index]);
	return differing === -1 ? 0 : left[differing]! - right[differing]!;
}

/** Parses `vibe 3.2.2` (optionally with a fourth build part, ignored). */
export function parseVibeVersion(output: string): number[] | null {
	const match = /^(?:vibe )?(\d+)\.(\d+)\.(\d+)(?:\.\d+)?$/.exec(output.trim());
	if (!match) return null;
	const parts = match.slice(1).map(Number);
	return parts.every(Number.isSafeInteger) ? parts : null;
}

/** First candidate meeting the minimum, in discovery order; else the newest outdated one. */
export async function resolveVibeInstallation(
	findBinaries: FindVibeBinaries = getVibeBinaryCandidates,
	readVersion: ReadVibeVersion = readVibeVersion,
	signal?: AbortSignal,
): Promise<VibeInstallationResolution> {
	const found = findBinaries();
	const candidates = typeof found === "string" ? [found] : found ?? [];
	const seen = new Set<string>();
	let bestOutdated: { binary: string; status: InstallationStatus; parts: number[] } | undefined;
	for (const binary of signal?.aborted ? [] : candidates) {
		if (signal?.aborted) break;
		if (!binary || seen.has(binary)) continue;
		seen.add(binary);
		let output: string;
		try {
			output = await readVersion(binary);
		} catch {
			if (signal?.aborted) break;
			continue;
		}
		if (signal?.aborted) break;
		const parts = parseVibeVersion(output);
		if (!parts) continue;
		const version = parts.join(".");
		if (compareVersionParts(parts, minimumParts) >= 0) {
			return { binary, status: { state: "meets-minimum", version, minimumVersion } };
		}
		if (!bestOutdated || compareVersionParts(parts, bestOutdated.parts) > 0) {
			bestOutdated = { binary, status: { state: "update-required", version, minimumVersion }, parts };
		}
	}
	if (bestOutdated) return { binary: bestOutdated.binary, status: bestOutdated.status };
	const state = seen.size || signal?.aborted ? "version-unchecked" : "not-found";
	return { binary: null, status: { state, version: null, minimumVersion } };
}

export type InspectVibeDeps = {
	/** Re-asks Vibe which catalog models it runs (models.ts; injected to avoid an import cycle). */
	refreshModels: () => Promise<{ catalog: VibeCatalog; models: unknown[] }>;
	/** Trusts the workspace when it is not yet (Check again restores a removed entry); true when trusted. */
	ensureTrust: () => Promise<boolean>;
	findBinary?: FindVibeBinaries;
	readVersion?: ReadVibeVersion;
};

export async function inspectVibeInstallation({ refreshModels, ensureTrust, findBinary = getVibeBinaryCandidates, readVersion = readVibeVersion }: InspectVibeDeps): Promise<MistralVibeStatus> {
	const { status } = await resolveVibeInstallation(findBinary, readVersion);
	// Only a usable install is asked which models it runs, or to trust the workspace.
	if (status.state !== "meets-minimum") return { ...status, catalog: "missing", modelCount: 0, trust: "missing" };
	const [{ catalog, models }, trusted] = await Promise.all([refreshModels(), ensureTrust()]);
	return { ...status, catalog: catalog.state, modelCount: models.length, trust: trusted ? "trusted" : "missing" };
}
