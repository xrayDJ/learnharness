import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpClosedError, AcpConnection, configOptionValues, openAcpSession } from "./acp-connection.ts";
import { toVibeServiceEnv } from "./cli-config.ts";
import { runVibeAcp, VibeVersionRefusedError, type RunVibe } from "./launch.ts";

const SERVICE_TIMEOUT_MS = 20_000;

type Session = { connection: AcpConnection; sessionId: string; configOptions: unknown[] };

/**
 * Opens one ACP session in `cwd` that never prompts the model, runs `use`, then
 * stops the agent. Null when Vibe is missing, failed or too slow; a version that
 * never runs here throws VibeVersionRefusedError.
 */
async function withServiceSession<T>(runVibe: RunVibe, cwd: string, use: (session: Session) => Promise<T>): Promise<T | null> {
	let child: Awaited<ReturnType<RunVibe>>;
	try {
		child = await runVibe({ cwd, env: toVibeServiceEnv() });
	} catch (error) {
		if (error instanceof VibeVersionRefusedError) throw error;
		return null;
	}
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

export type ListAcceptedModels = (runVibe?: RunVibe) => Promise<string[] | null>;

/**
 * The model names Vibe offers a session (its `model` option), read in an empty folder. No
 * model call. None for a Vibe version that never runs here, so its models are unavailable.
 */
export const listVibeAcceptedModels: ListAcceptedModels = async (runVibe: RunVibe = runVibeAcp) => {
	const cwd = await mkdtemp(join(tmpdir(), "learnharness-mistral-vibe-models-"));
	try {
		const names = await withServiceSession(runVibe, cwd, async ({ configOptions }) => configOptionValues(configOptions, "model"));
		return names && names.length > 0 ? names : null;
	} catch (error) {
		if (error instanceof VibeVersionRefusedError) return [];
		throw error;
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
};
