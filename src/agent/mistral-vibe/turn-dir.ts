import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { PATHS } from "../../../config.ts";

const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;
/** Vibe refuses a blank system prompt; the patch refuses to fall back to Vibe's own. */
const BLANK_PROMPT_FALLBACK = "You are a helpful tutor.";

export type VibeTurnDir = {
	/** Removed whole when the run ends. */
	dir: string;
	/** The tutor's prompt, read by the patch (LH_VIBE_SYSTEM_PROMPT_FILE). */
	promptFile: string;
	/** Vibe's working folder: empty, and never trusted, so Vibe loads nothing from it. */
	cwd: string;
};

export function vibeTurnsDir(dataDir: string = PATHS.data): string {
	return path.join(dataDir, "mistral-vibe", "turns");
}

/** A fresh private folder for one Vibe run: the prompt file and an empty working folder. */
export async function createVibeTurnDir(systemPrompt: string, turns: string = vibeTurnsDir()): Promise<VibeTurnDir> {
	await mkdir(turns, { recursive: true, mode: PRIVATE_DIR_MODE });
	const dir = await mkdtemp(path.join(turns, "turn-"));
	try {
		const promptFile = path.join(dir, "prompt.md");
		const cwd = path.join(dir, "work");
		await writeFile(promptFile, systemPrompt.trim() ? systemPrompt : BLANK_PROMPT_FALLBACK, { mode: PRIVATE_FILE_MODE });
		await mkdir(cwd, { mode: PRIVATE_DIR_MODE });
		return { dir, promptFile, cwd };
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}

export async function removeVibeTurnDir(dir: string): Promise<void> {
	await rm(dir, { recursive: true, force: true });
}
