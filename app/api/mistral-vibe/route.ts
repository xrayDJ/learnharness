import { mistralVibeInstallationResponse } from "@/src/server";

/** Installation/version and catalog-cache state only; never reads auth status or makes a model request. */
export async function GET(request: Request) {
	return mistralVibeInstallationResponse(request);
}
