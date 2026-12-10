import type { ThinkingLevel, Api, Model } from "@earendil-works/pi-ai";

import { externalCliEnv } from "../../core/auth-env.ts";

/** Every Vibe built-in tool: the names in Vibe 3.2.2's config schema `tools` table, plus
 * the Core tools it omits there. The headless CLI cannot hide them (its file system tools
 * are wired into the Rust core), so each is pinned to `never` and refused. */
export const VIBE_BUILTIN_TOOLS = [
	"ask_user_question", "bash", "bash_log_file", "bash_output", "bash_sessions", "bash_stdin",
	"edit", "git_bash", "git_bash_log_file", "git_bash_output", "git_bash_sessions", "git_bash_stdin",
	"grep", "powershell", "powershell_log_file", "powershell_output", "powershell_sessions", "powershell_stdin",
	"read_file", "skill", "task", "todo", "web_fetch", "write_file",
	"run_typescript", "unified_harness_scratchpad",
] as const;

/** Inherited variables that would narrow or re-scope the tool set; the bridge must stay reachable. */
const DROPPED_INHERITED = ["VIBE_ENABLED_TOOLS", "VIBE_DISABLED_TOOLS", "VIBE_DEFAULT_AGENT", "VIBE_DEFAULT_APPROVAL_POLICY", "VIBE_ACTIVE_MODEL", "VIBE_SYSTEM_PROMPT_ID"];

/** The `VIBE_TOOLS` table: this turn's bridge tools always run; every built-in is refused. */
export function toVibeToolPermissions(bridgePermissionNames: readonly string[]): Record<string, { permission: "always" | "never" }> {
	const table: Record<string, { permission: "always" | "never" }> = {};
	for (const name of VIBE_BUILTIN_TOOLS) table[name] = { permission: "never" };
	for (const name of bridgePermissionNames) table[name] = { permission: "always" };
	return table;
}

/**
 * Child env: the server's own env minus LearnHarness-injected credentials (Vibe owns its auth
 * through its keyring/`.env`), with VIBE_* overrides. Vibe's environment layer outranks the
 * user and project config.toml; only an enforced admin config sits above it.
 */
export function toVibeEnv(input: { mcpServersEnv: string; bridgePermissionNames: readonly string[] }, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const result = externalCliEnv(env);
	for (const name of Object.keys(result)) {
		if (DROPPED_INHERITED.includes(name.toUpperCase())) delete result[name];
	}
	return {
		...result,
		VIBE_MCP_SERVERS: input.mcpServersEnv,
		VIBE_TOOLS: JSON.stringify(toVibeToolPermissions(input.bridgePermissionNames)),
		VIBE_BYPASS_TOOL_PERMISSIONS: "false",
		VIBE_OUTSIDE_WORKDIR: "deny",
		VIBE_ENABLE_BACKGROUND_PROCESSES: "false",
		VIBE_ENABLE_SUBAGENTS: "false",
		VIBE_ENABLE_CONNECTORS: "false",
		// Also drops ~/.vibe/AGENTS.md: the tutor's prompt must not inherit user instructions.
		VIBE_INCLUDE_PROJECT_CONTEXT: "false",
		VIBE_SESSION_LOGGING__ENABLED: "false",
		VIBE_ENABLE_UPDATE_CHECKS: "false",
		VIBE_ENABLE_AUTO_UPDATE: "false",
	};
}

/** `--thinking` value: the model's own wire level, "off" when unset and the model can turn it off. */
export function toVibeThinking(model: Model<Api>, level: ThinkingLevel | undefined): string | undefined {
	if (!model.reasoning) return undefined;
	const map = model.thinkingLevelMap ?? {};
	if (!level) return map.off ?? undefined;
	return map[level] ?? undefined;
}

export type VibeArgsInput = {
	model: string;
	thinking: string | undefined;
	promptFile: string;
	systemPromptFile: string;
	outputDir: string;
};

export function toVibeArgs(input: VibeArgsInput): string[] {
	return [
		"--prompt-file", input.promptFile,
		"--output", "streaming",
		"--system-prompt-file", input.systemPromptFile,
		"--model", input.model,
		...(input.thinking ? ["--thinking", input.thinking] : []),
		// "ask" with no one to ask refuses every call that lacks an `always` permission.
		"--agent", "default",
		"--approval-policy", "ask",
		"--output-dir", input.outputDir,
	];
}
