import { inspectVibeInstallation } from "../agent/mistral-vibe/installation.ts";
import { refreshVibeModels } from "../agent/mistral-vibe/models.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { ensureMistralVibeTrust, mistralVibeEnabled } from "./mistral-vibe-config.ts";

/** The Settings status seam: initialize provenance before any child env is copied.
 * Also restores the workspace trust if its entry was removed outside LearnHarness. */
export async function mistralVibeInstallationStatus() {
	initAuthEnv();
	return inspectVibeInstallation({ refreshModels: refreshVibeModels, ensureTrust: () => ensureMistralVibeTrust() });
}

/** Same-origin browser intent, not user authentication. No CORS grants. */
export async function mistralVibeInstallationResponse(
	request: Request,
	inspect = mistralVibeInstallationStatus,
	enabled = mistralVibeEnabled,
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET" || !origin
		|| request.headers.get("x-learnharness-mistral-vibe") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "Mistral Vibe checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	if (!enabled()) return Response.json({ error: "Mistral Vibe is disabled." }, { status: 403, headers });
	return Response.json(await inspect(), { headers });
}
