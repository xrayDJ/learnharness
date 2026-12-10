import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpClosedError, AcpConnection, configOptionValues, openAcpSession } from "./acp-connection.ts";
import { toVibeServiceEnv } from "./cli-config.ts";
import { runVibeAcp, type RunVibe } from "./launch.ts";
import { vibeWorkspaceDir } from "./workspace.ts";

const SERVICE_TIMEOUT_MS = 20_000;

type Session = { connection: AcpConnection; sessionId: string; configOptions: unknown[] };

/**
 * Opens one ACP session in `cwd` that never prompts the model, runs `use`, then
 * stops the agent. Null when Vibe is missing, unusable or too slow.
 */
async function withServiceSession<T>(runVibe: RunVibe, cwd: string, use: (session: Session) => Promise<T>): Promise<T | null> {
	let child: Awaited<ReturnType<RunVibe>>;
	try { child = await runVibe({ cwd, env: toVibeServiceEnv() }); } catch { return null; }
	if (!child) return null;
	const connection = new AcpConnection(child, {
		onNotification: () => {},
		onRequest: () => { throw new Error("not supported"); },
		onProtocolError: (error) => connection.close(error),
	});
	child.once("close", () => connection.close(new AcpClosedError("vibe-acp exited")));
	child.once("error", () => connection.close(new AcpClosedError("vibe-acp failed to start")));
	child.stderr.resume();
	const timer = setTimeout(() => connection.close(new AcpClosedError("vibe-acp timed out")), SERVICE_TIMEOUT_MS);
	try {
		const session = await openAcpSession(connection, cwd);
		return await use({ connection, ...session });
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		connection.close(new AcpClosedError("done"));
		child.kill();
	}
}

/** Asks Vibe to trust LearnHarness's workspace (`trust_cwd`), as its own trust prompt would. True when Vibe reports it trusted. */
export async function grantVibeWorkspaceTrust(runVibe: RunVibe = runVibeAcp, workspace: string = vibeWorkspaceDir()): Promise<boolean> {
	// Vibe offers a decision only for a folder holding something it would load. An empty
	// `.vibe/prompts` qualifies and changes nothing: turns run in their own subfolders.
	await mkdir(join(workspace, ".vibe", "prompts"), { recursive: true, mode: 0o700 });
	const result = await withServiceSession(runVibe, workspace, async ({ connection, sessionId }) => {
		const decided = await connection.request("_trust/decision", { sessionId, decision: "trust_cwd", cwd: workspace });
		return decided.trust_status === "trusted";
	});
	return result === true;
}

export type ListAcceptedModels = () => Promise<string[] | null>;

/** The model names Vibe offers a session (its `model` option), read in an empty folder. No model call. */
export const listVibeAcceptedModels: ListAcceptedModels = async () => {
	const cwd = await mkdtemp(join(tmpdir(), "learnharness-mistral-vibe-models-"));
	try {
		const names = await withServiceSession(runVibeAcp, cwd, async ({ configOptions }) => configOptionValues(configOptions, "model"));
		return names && names.length > 0 ? names : null;
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
};
