import * as fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { PATHS } from "../../../config.ts";
import { vibeHome } from "./catalog.ts";
import { VIBE_BUILTIN_TOOLS } from "./cli-config.ts";
import { VIBE_AGENT_NAME } from "./constants.ts";

const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;
const BLANK_PROMPT_FALLBACK = "You are a helpful tutor.";

/**
 * The one folder LearnHarness asks Vibe to trust. Vibe reads a project's
 * `.vibe/prompts` and `.vibe/agents` only in a trusted folder, and a trust
 * decision covers every folder below it, so each turn runs in its own
 * subfolder of `turns/` with its own prompt and agent profile.
 */
export function vibeWorkspaceDir(dataDir: string = PATHS.data): string {
	return path.join(dataDir, "mistral-vibe", "workspace");
}

export function vibeTrustFile(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(vibeHome(env), "trusted_folders.toml");
}

/** Vibe stores a decision under the folder's resolved path (`Path.resolve()`). */
function trustEntry(workspace: string): string {
	try { return fs.realpathSync(workspace); } catch { return path.resolve(workspace); }
}

/** Vibe writes the file with its own TOML writer: `trusted = [` one quoted path per line `]`. */
function quoted(entry: string): string {
	return JSON.stringify(entry);
}

function trustedSection(text: string): string {
	const start = text.search(/^trusted\s*=/m);
	if (start === -1) return "";
	const end = text.slice(start).search(/^untrusted\s*=/m);
	return end === -1 ? text.slice(start) : text.slice(start, start + end);
}

/** Whether Vibe's trust file lists the workspace as trusted. Never throws. */
export function isVibeWorkspaceTrusted(workspace: string = vibeWorkspaceDir(), trustFile: string = vibeTrustFile()): boolean {
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ trustFile, "utf8"); } catch { return false; }
	return trustedSection(text).includes(quoted(trustEntry(workspace)));
}

/**
 * Removes exactly LearnHarness's own entry from Vibe's trust file, keeping
 * everything else byte for byte. Returns false when there was none. The new
 * file is swapped in whole, keeping the old file's mode.
 */
export function removeVibeWorkspaceTrust(workspace: string = vibeWorkspaceDir(), trustFile: string = vibeTrustFile()): boolean {
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ trustFile, "utf8"); } catch { return false; }
	const token = quoted(trustEntry(workspace));
	const lines = text.split("\n");
	let next: string | undefined;
	const ownLine = lines.findIndex((line) => line.trim() === token || line.trim() === `${token},`);
	if (ownLine !== -1) {
		lines.splice(ownLine, 1);
		next = lines.join("\n");
	} else if (text.includes(token)) {
		// An inline list (`trusted = ["a", "b"]`): drop the token and one separator.
		next = text.replace(`${token}, `, "").replace(`, ${token}`, "").replace(token, "");
	}
	if (next === undefined || next === text) return false;
	const mode = fs.statSync(/* turbopackIgnore: true */ trustFile).mode & 0o777;
	const temporary = path.join(/* turbopackIgnore: true */ path.dirname(trustFile), `.${path.basename(trustFile)}.learnharness-${process.pid}`);
	fs.writeFileSync(temporary, next, { mode });
	fs.renameSync(temporary, trustFile);
	return true;
}

/** The per-turn agent profile: the tutor's prompt, and every Vibe built-in refused. */
export function vibeAgentProfile(): string {
	const lines = [
		`display_name = "LearnHarness"`,
		`system_prompt_id = ${quoted(VIBE_AGENT_NAME)}`,
	];
	for (const tool of VIBE_BUILTIN_TOOLS) lines.push("", `[tools.${tool}]`, `permission = "never"`);
	return `${lines.join("\n")}\n`;
}

/** A fresh turn folder inside the trusted workspace with the tutor's prompt and agent profile. */
export async function createVibeTurnDir(systemPrompt: string, workspace: string = vibeWorkspaceDir()): Promise<string> {
	const turns = path.join(workspace, "turns");
	await mkdir(turns, { recursive: true, mode: PRIVATE_DIR_MODE });
	const dir = await mkdtemp(path.join(turns, "turn-"));
	try {
		const vibeDir = path.join(dir, ".vibe");
		await mkdir(path.join(vibeDir, "prompts"), { recursive: true, mode: PRIVATE_DIR_MODE });
		await mkdir(path.join(vibeDir, "agents"), { recursive: true, mode: PRIVATE_DIR_MODE });
		// Vibe refuses a blank prompt rather than falling back silently.
		await writeFile(path.join(vibeDir, "prompts", `${VIBE_AGENT_NAME}.md`), systemPrompt.trim() ? systemPrompt : BLANK_PROMPT_FALLBACK, { mode: PRIVATE_FILE_MODE });
		await writeFile(path.join(vibeDir, "agents", `${VIBE_AGENT_NAME}.toml`), vibeAgentProfile(), { mode: PRIVATE_FILE_MODE });
		return dir;
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}

export async function removeVibeTurnDir(dir: string): Promise<void> {
	await rm(dir, { recursive: true, force: true });
}
