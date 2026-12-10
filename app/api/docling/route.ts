import { doclingStatusResponse } from "@/src/server";

/** Install state of the local PDF reader only; never starts docling-serve. */
export async function GET(request: Request) {
	return doclingStatusResponse(request);
}
