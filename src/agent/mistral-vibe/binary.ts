import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type VibeBinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homeDir: string;
	cwd?: string;
	isExecutable: (path: string) => boolean;
};

function knownDirs(lookup: VibeBinaryLookup, paths: path.PlatformPath): string[] {
	const { env, homeDir, platform } = lookup;
	// `uv tool install mistral-vibe` and the official installer link into ~/.local/bin
	// (or $UV_TOOL_BIN_DIR / $XDG_BIN_HOME); pipx uses $PIPX_BIN_DIR or ~/.local/bin.
	const dirs = [
		env.UV_TOOL_BIN_DIR,
		env.XDG_BIN_HOME,
		env.PIPX_BIN_DIR,
		paths.join(homeDir, ".local", "bin"),
	].filter((dir): dir is string => !!dir && paths.isAbsolute(dir));
	if (platform === "win32") return dirs;
	return [
		...dirs,
		"/opt/homebrew/bin",
		"/usr/local/bin",
		// Nix profiles are only on PATH after shell init, so desktop launches never see them.
		...(env.USER ? [paths.join("/etc/profiles/per-user", env.USER, "bin")] : []),
		paths.join(homeDir, ".nix-profile", "bin"),
		"/run/current-system/sw/bin",
	];
}

function* iterateVibeBinaries(lookup: VibeBinaryLookup): IterableIterator<string> {
	const { env, platform, cwd = process.cwd(), isExecutable } = lookup;
	const paths = platform === "win32" ? path.win32 : path.posix;
	// Direct spawn uses no shell, so only a directly runnable executable counts.
	const name = platform === "win32" ? "vibe.exe" : "vibe";
	const searchPath = env.PATH ?? (platform === "win32" ? env.Path : undefined) ?? "";
	const seen = new Set<string>();
	for (const dir of [...searchPath.split(paths.delimiter).filter(Boolean), ...knownDirs(lookup, paths)]) {
		const candidate = paths.resolve(cwd, dir, name);
		const key = platform === "win32" ? candidate.toLowerCase() : candidate;
		if (seen.has(key) || !isExecutable(candidate)) continue;
		seen.add(key);
		yield candidate;
	}
}

export function resolveVibeBinaries(lookup: VibeBinaryLookup): string[] {
	return [...iterateVibeBinaries(lookup)];
}

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function getVibeLookup(): VibeBinaryLookup {
	return { env: process.env, platform: process.platform, homeDir: os.homedir(), isExecutable: isExecutableFile };
}

export function getVibeBinaryCandidates(): IterableIterator<string> {
	return iterateVibeBinaries(getVibeLookup());
}

/** `vibe-acp`, installed beside `vibe` by every Vibe install method. */
export function acpBinaryFor(vibeBinary: string, platform: NodeJS.Platform = process.platform): string {
	const paths = platform === "win32" ? path.win32 : path.posix;
	return paths.join(paths.dirname(vibeBinary), platform === "win32" ? "vibe-acp.exe" : "vibe-acp");
}

export function isAcpBinaryPresent(vibeBinary: string): boolean {
	return isExecutableFile(acpBinaryFor(vibeBinary));
}

export function getVibeBinary(): string | null {
	for (const candidate of getVibeBinaryCandidates()) return candidate;
	return null;
}
