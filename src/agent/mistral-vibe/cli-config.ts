import type { ThinkingLevel, Api, Model } from "@earendil-works/pi-ai";

import { externalCliEnv } from "../../core/auth-env.ts";
import { createHash } from "node:crypto";

import { VIBE_PATCH_AFFINITY, VIBE_PATCH_PROMPT_FILE, VIBE_PATCH_SWITCH } from "./patch.ts";

/** Every Vibe built-in tool: the names in Vibe 3.2.5's config schema `tools` table, plus
 * the Core tools it omits there and the native `web_search` it provides. The patch (patch.ts)
 * keeps them from the model; each is also pinned to `never` in `VIBE_TOOLS`, so one that
 * slipped through is still refused. `web_search` alone is allowed in a research turn
 * (toVibeToolPermissions). */
export const VIBE_BUILTIN_TOOLS = [
	"ask_user_question", "bash", "bash_log_file", "bash_output", "bash_sessions", "bash_stdin",
	"edit", "git_bash", "git_bash_log_file", "git_bash_output", "git_bash_sessions", "git_bash_stdin",
	"grep", "powershell", "powershell_log_file", "powershell_output", "powershell_sessions", "powershell_stdin",
	"read_file", "skill", "task", "todo", "web_fetch", "web_search", "write_file",
	"run_typescript", "unified_harness_scratchpad",
] as const;

/** Vibe's own `web_search` tool, as the model and `VIBE_TOOLS` name it. */
export const VIBE_WEB_SEARCH_TOOL = "web_search";

/**
 * LearnHarness's web search tool (src/agent/tools/web.ts), which needs a search API key.
 * A turn that carries it is a research turn: there Vibe's own `web_search` stands in for it.
 */
export const LEARNHARNESS_WEB_SEARCH_TOOL = "web_search";

/** Inherited variables that would narrow or re-scope the tool set (the bridge must stay
 * reachable), or load other Python code into Vibe beside the patch. */
const DROPPED_INHERITED = [
	"VIBE_ENABLED_TOOLS", "VIBE_DISABLED_TOOLS", "VIBE_DEFAULT_AGENT", "VIBE_DEFAULT_APPROVAL_POLICY", "VIBE_ACTIVE_MODEL", "VIBE_SYSTEM_PROMPT_ID",
	"PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PYTHONSAFEPATH", "PYTHONNOUSERSITE", "PYTHONINSPECT",
	VIBE_PATCH_SWITCH, VIBE_PATCH_PROMPT_FILE, VIBE_PATCH_AFFINITY,
];

/** A one-way, stable stand-in for a LearnHarness chat id: Mistral never sees the id itself. */
export function toVibeAffinityId(sessionId: string): string {
	return createHash("sha256").update(`learnharness-vibe-affinity:${sessionId}`).digest("hex").slice(0, 32);
}

/** Vibe's own tools that `VIBE_DISABLED_TOOLS` switches off (the patch handles the Core ones). */
export const VIBE_DISABLED_EXTRAS = ["todo", "unified_harness_scratchpad", "cron", "compact_context", "get_goal", "create_goal", "update_goal"] as const;

/** One entry of the `VIBE_TOOLS` table; `source: "off"` is Vibe's own switch for removing its native web fetch. */
export type VibeToolSetting = { permission: "always" | "never"; source?: "off" };

/**
 * The `VIBE_TOOLS` table: this turn's bridge tools always run; every built-in is refused, except
 * Vibe's own web search in a research turn. LearnHarness refuses every permission prompt, so
 * `ask` could never run it; the explicit `always` also outranks `[tools.web_search]` in the
 * user's config.toml, and `enable_connectors = false`, which would otherwise hide the tool.
 * Vibe 3.2.5 offers its native web fetch whenever its source resolves to `local` (the default
 * without connectors), whatever the permission says: only `source = "off"` removes it, and so
 * the clash with a bridged tool of that name (the researcher's `web_fetch`).
 */
export function toVibeToolPermissions(bridgePermissionNames: readonly string[], nativeWebSearch = false): Record<string, VibeToolSetting> {
	const table: Record<string, VibeToolSetting> = {};
	for (const name of VIBE_BUILTIN_TOOLS) table[name] = { permission: "never" };
	table.web_fetch = { permission: "never", source: "off" };
	if (nativeWebSearch) table[VIBE_WEB_SEARCH_TOOL] = { permission: "always" };
	for (const name of bridgePermissionNames) table[name] = { permission: "always" };
	return table;
}

/** Settings every vibe-acp child gets: no update checks, logging, project context or extra agents. */
function lockedDownEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const result = externalCliEnv(env);
	for (const name of Object.keys(result)) {
		if (DROPPED_INHERITED.includes(name.toUpperCase())) delete result[name];
	}
	return {
		...result,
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

/** Env for a session that runs no turn (the model list): stock Vibe, unpatched. */
export function toVibeServiceEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return lockedDownEnv(env);
}

/**
 * Turn env: the server's own env minus LearnHarness-injected credentials (Vibe owns its auth
 * through its keyring/`.env`), with VIBE_* overrides. Vibe's environment layer outranks the
 * user and project config.toml; only an enforced admin config sits above it. PYTHONPATH and
 * the switch load the patch, which gives Vibe the tutor's prompt from `promptFile`.
 */
export function toVibeEnv(
	input: { mcpServersEnv: string; bridgePermissionNames: readonly string[]; nativeWebSearch?: boolean; patchDir: string; promptFile: string; sessionId?: string },
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return {
		...lockedDownEnv(env),
		VIBE_MCP_SERVERS: input.mcpServersEnv,
		VIBE_TOOLS: JSON.stringify(toVibeToolPermissions(input.bridgePermissionNames, input.nativeWebSearch)),
		VIBE_DISABLED_TOOLS: JSON.stringify(VIBE_DISABLED_EXTRAS),
		// No hidden second model call per turn to title a session LearnHarness never shows.
		VIBE_TEST_DISABLE_AUTO_TITLE: "1",
		PYTHONPATH: input.patchDir,
		[VIBE_PATCH_SWITCH]: "1",
		[VIBE_PATCH_PROMPT_FILE]: input.promptFile,
		// Without a chat, Vibe keeps its own per-session affinity.
		...(input.sessionId ? { [VIBE_PATCH_AFFINITY]: toVibeAffinityId(input.sessionId) } : {}),
	};
}

/** The ACP `thinking` value: the model's own wire level, "off" when unset and the model can turn it off. */
export function toVibeThinking(model: Model<Api>, level: ThinkingLevel | undefined): string | undefined {
	if (!model.reasoning) return undefined;
	const map = model.thinkingLevelMap ?? {};
	if (!level) return map.off ?? undefined;
	return map[level] ?? undefined;
}
