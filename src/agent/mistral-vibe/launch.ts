import * as fs from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { acpBinaryFor, getVibeBinaryCandidates } from "./binary.ts";
import { unsupportedVibeMessage } from "../../core/contracts/mistral-vibe.ts";
import { MistralVibeError } from "./constants.ts";
import { readVibeVersion, resolveVibeInstallation, type FindVibeBinaries, type ReadVibeVersion } from "./installation.ts";

export class VibeLaunchError extends Error {}

/** A version that never runs here (outdated or unsupported), as opposed to a failed check. */
export class VibeVersionRefusedError extends VibeLaunchError {}

export type RunVibeOptions = { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; assertDispatch?: () => void };
/** Starts `vibe-acp`; null when Vibe is not installed. */
export type RunVibe = (options: RunVibeOptions) => ChildProcessWithoutNullStreams | null | Promise<ChildProcessWithoutNullStreams | null>;

function isFile(filePath: string): boolean {
	try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

/** Injectable seams keep verification offline; production uses the installed CLI. */
export function createVibeLauncher({
	findBinary = getVibeBinaryCandidates,
	readVersion = readVibeVersion,
	spawnProcess = spawn,
	acpBinary = (vibe: string) => acpBinaryFor(vibe),
	acpExists = isFile,
}: {
	findBinary?: FindVibeBinaries;
	readVersion?: ReadVibeVersion;
	spawnProcess?: typeof spawn;
	acpBinary?: (vibe: string) => string;
	acpExists?: (path: string) => boolean;
} = {}): RunVibe {
	return async (options) => {
		if (options.signal?.aborted) throw new VibeLaunchError("Request was aborted");
		const { binary, status } = await resolveVibeInstallation(findBinary, readVersion, options.signal, options.assertDispatch);
		if (options.signal?.aborted) throw new VibeLaunchError("Request was aborted");
		if (status.state === "not-found") return null;
		if (status.state === "update-required") {
			throw new VibeVersionRefusedError(`Mistral Vibe ${status.version} requires an update. LearnHarness requires at least ${status.minimumVersion}; update Vibe outside LearnHarness.`);
		}
		if (status.state === "unsupported") throw new VibeVersionRefusedError(unsupportedVibeMessage(status.version ?? ""));
		if (status.state !== "meets-minimum" || !binary) {
			throw new VibeLaunchError("Mistral Vibe's version could not be checked. Check your installation outside LearnHarness and try again.");
		}
		const acp = acpBinary(binary);
		if (!acpExists(acp)) throw new VibeLaunchError(`${MistralVibeError.AcpNotFound}. Reinstall Mistral Vibe outside LearnHarness.`);
		options.assertDispatch?.();
		return spawnProcess(acp, [], { cwd: options.cwd, env: options.env, stdio: "pipe", windowsHide: true });
	};
}

export const runVibeAcp: RunVibe = createVibeLauncher();
