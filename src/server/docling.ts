import { doclingResolution } from "../agent/docling/reader.ts";
import { doclingDeviceLabel } from "../agent/docling/runtime.ts";
import { doclingServer } from "../agent/docling/server.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

/** What Settings' "PDF reading" group shows. Never starts anything. */
export interface DoclingStatus {
	state: "ready" | "disabled" | "not-installed" | "unusable";
	/** The model's display name, when installed. */
	model: string | null;
	/** The device setup installed for, e.g. "GPU (ROCm gfx1151)". */
	device: string | null;
	/** Why an installed Docling can't be used. */
	reason: string | null;
	/** Whether docling-serve is running right now. */
	running: boolean;
}

export function doclingStatus(): DoclingStatus {
	const resolution = doclingResolution();
	const running = doclingServer().running;
	switch (resolution.kind) {
		case "ready":
			return { state: "ready", model: resolution.plan.label, device: doclingDeviceLabel(resolution.plan), reason: null, running };
		case "unusable":
			return { state: "unusable", model: null, device: null, reason: resolution.reason, running };
		default:
			return { state: resolution.kind, model: null, device: null, reason: null, running };
	}
}

/** Same-origin browser intent, not user authentication. No CORS grants. */
export function doclingStatusResponse(request: Request, status = doclingStatus): Response {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET" || !origin
		|| request.headers.get("x-learnharness-docling") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "Docling checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	return Response.json(status(), { headers });
}
