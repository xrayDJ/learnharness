/**
 * GET /api/dictation/status — what the local STT runtime is doing, in one body.
 *
 * Diagnostics only: the renderer talks to the bridge directly on
 * `ws://127.0.0.1:8765` (decision 1, `docs/local-stt-implementation-plan.md`),
 * so nothing in the dictation path consults this. It exists so the guided
 * `scripts/local.sh setup` flow, a support question, and the app's own logs can
 * all answer "why is dictation not working" without reading a terminal.
 *
 * The body is `DictationStatus` (src/server/stt/supervisor.ts):
 *   {available, error, model, backend, device, rejections, languageRefused, fault}
 * `error` is an availability blocker only — a fault that kept the transcript
 * rides `fault`, and a refused language rides `languageRefused` (decisions 9
 * and 10), so a healthy bridge never reads as broken. Always 200: a missing
 * runtime is a reported state, not a request failure.
 */

import { dictationStatus } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(dictationStatus());
}
