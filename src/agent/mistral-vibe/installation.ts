import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { MISTRAL_VIBE_MINIMUM_VERSION, MISTRAL_VIBE_SUPPORTED_VERSIONS, type MistralVibeStatus } from "../../core/contracts/mistral-vibe.ts";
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

type InstallationStatus = Omit<MistralVibeStatus, "catalog" | "modelCount">;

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

/** Parses `vibe 3.2.5` (optionally with a fourth build part, ignored). */
export function parseVibeVersion(output: string): number[] | null {
	const match = /^(?:vibe )?(\d+)\.(\d+)\.(\d+)(?:\.\d+)?$/.exec(output.trim());
	if (!match) return null;
	const parts = match.slice(1).map(Number);
	return parts.every(Number.isSafeInteger) ? parts : null;
}

/**
 * The first supported candidate, in discovery order; else the newest unsupported (newer)
 * one; else the newest outdated one. Only verified versions run: LearnHarness patches
 * Vibe's internals (patch.ts), which may change in any release.
 */
export async function resolveVibeInstallation(
	findBinaries: FindVibeBinaries = getVibeBinaryCandidates,
	readVersion: ReadVibeVersion = readVibeVersion,
	signal?: AbortSignal,
	assertDispatch?: () => void,
): Promise<VibeInstallationResolution> {
	const found = findBinaries();
	const candidates = typeof found === "string" ? [found] : found ?? [];
	const seen = new Set<string>();
	let bestOutdated: { binary: string; status: InstallationStatus; parts: number[] } | undefined;
	let bestUnsupported: { binary: string; status: InstallationStatus; parts: number[] } | undefined;
	for (const binary of signal?.aborted ? [] : candidates) {
		if (signal?.aborted) break;
		if (!binary || seen.has(binary)) continue;
		seen.add(binary);
		// Check each candidate, including fallback after an asynchronous probe.
		assertDispatch?.();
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
		if (MISTRAL_VIBE_SUPPORTED_VERSIONS.includes(version)) {
			return { binary, status: { state: "meets-minimum", version, minimumVersion } };
		}
		if (compareVersionParts(parts, minimumParts) >= 0) {
			if (!bestUnsupported || compareVersionParts(parts, bestUnsupported.parts) > 0) {
				bestUnsupported = { binary, status: { state: "unsupported", version, minimumVersion }, parts };
			}
			continue;
		}
		if (!bestOutdated || compareVersionParts(parts, bestOutdated.parts) > 0) {
			bestOutdated = { binary, status: { state: "update-required", version, minimumVersion }, parts };
		}
	}
	const best = bestUnsupported ?? bestOutdated;
	if (best) return { binary: best.binary, status: best.status };
	const state = seen.size || signal?.aborted ? "version-unchecked" : "not-found";
	return { binary: null, status: { state, version: null, minimumVersion } };
}

export type InspectVibeDeps = {
	/** Re-asks Vibe which catalog models it runs (models.ts; injected to avoid an import cycle). */
	refreshModels: () => Promise<{ catalog: VibeCatalog; models: unknown[] }>;
	findBinary?: FindVibeBinaries;
	readVersion?: ReadVibeVersion;
};

export async function inspectVibeInstallation({ refreshModels, findBinary = getVibeBinaryCandidates, readVersion = readVibeVersion }: InspectVibeDeps): Promise<MistralVibeStatus> {
	const { status } = await resolveVibeInstallation(findBinary, readVersion);
	// Only a usable install is asked which models it runs.
	if (status.state !== "meets-minimum") return { ...status, catalog: "missing", modelCount: 0 };
	const { catalog, models } = await refreshModels();
	return { ...status, catalog: catalog.state, modelCount: models.length };
}
