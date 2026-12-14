import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpClosedError, AcpConnection, configOptionEntries, openAcpSession, type ConfigOptionEntry } from "./acp-connection.ts";
import type { VibeListModel } from "./catalog.ts";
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

export type ListAcceptedModels = (runVibe?: RunVibe) => Promise<VibeListModel[] | null>;

/** One `model` option entry: the alias it selects by, the name Vibe shows, the model name Vibe sends, and the
 *  thinking levels it reports in `_meta.thinking_levels`. */
function listedModel(entry: ConfigOptionEntry): VibeListModel {
	const levels = entry.meta.thinking_levels;
	return {
		alias: entry.value,
		name: entry.name,
		modelName: entry.description,
		thinkingLevels: Array.isArray(levels) ? levels.filter((level): level is string => typeof level === "string") : [],
	};
}

/**
 * The models Vibe offers a session (its `model` option), read in an empty folder. No
 * model call. None for a Vibe version that never runs here, so its models are unavailable.
 */
export const listVibeAcceptedModels: ListAcceptedModels = async (runVibe: RunVibe = runVibeAcp) => {
	const cwd = await mkdtemp(join(tmpdir(), "learnharness-mistral-vibe-models-"));
	try {
		const models = await withServiceSession(runVibe, cwd, async ({ configOptions }) => configOptionEntries(configOptions, "model").map(listedModel));
		return models && models.length > 0 ? models : null;
	} catch (error) {
		if (error instanceof VibeVersionRefusedError) return [];
		throw error;
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
};
