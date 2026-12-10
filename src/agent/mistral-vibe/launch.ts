import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { getVibeBinaryCandidates } from "./binary.ts";
import { readVibeVersion, resolveVibeInstallation, type FindVibeBinaries, type ReadVibeVersion } from "./installation.ts";

export class VibeLaunchError extends Error {}

export type RunVibeOptions = { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };
export type RunVibe = (args: string[], options: RunVibeOptions) => ChildProcessWithoutNullStreams | null | Promise<ChildProcessWithoutNullStreams | null>;

/** Injectable seams keep verification offline; production uses the installed CLI. */
export function createVibeLauncher({
	findBinary = getVibeBinaryCandidates,
	readVersion = readVibeVersion,
	spawnProcess = spawn,
}: {
	findBinary?: FindVibeBinaries;
	readVersion?: ReadVibeVersion;
	spawnProcess?: typeof spawn;
} = {}): RunVibe {
	return async (args, options) => {
		if (options.signal?.aborted) throw new VibeLaunchError("Request was aborted");
		const { binary, status } = await resolveVibeInstallation(findBinary, readVersion, options.signal);
		if (options.signal?.aborted) throw new VibeLaunchError("Request was aborted");
		if (status.state === "not-found") return null;
		if (status.state === "update-required") {
			throw new VibeLaunchError(`Mistral Vibe ${status.version} requires an update. LearnHarness requires at least ${status.minimumVersion}; update Vibe outside LearnHarness.`);
		}
		if (status.state !== "meets-minimum" || !binary) {
			throw new VibeLaunchError("Mistral Vibe's version could not be checked. Check your installation outside LearnHarness and try again.");
		}
		return spawnProcess(binary, args, { cwd: options.cwd, env: options.env, stdio: "pipe", windowsHide: true });
	};
}
