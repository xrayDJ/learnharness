/** What a Pi response shows from one Vibe headless entry. */
export type VibeEntryEvent = { type: "text"; text: string } | { type: "thinking"; text: string };

/**
 * One `--output streaming` line: a whole conversation entry. Returns its id and the
 * event it contributes, if any. User messages, tool effects (Vibe prints those only
 * after they ran) and unknown entry types contribute nothing. Throws on non-JSON.
 */
export function parseVibeEntry(line: string): { id: string; event: VibeEntryEvent | null } | null {
	const entry = JSON.parse(line) as unknown;
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
	const record = entry as Record<string, unknown>;
	if (typeof record.id !== "string") return null;
	// A still-generating entry is printed again once settled; only the settled one counts.
	if (record.generationStatus !== undefined && record.generationStatus !== "completed") return null;
	const id = record.id;

	if (record.type === "reasoning") {
		const text = typeof record.text === "string" ? record.text : "";
		return { id, event: text.trim() ? { type: "thinking", text } : null };
	}

	if (record.type === "message" && record.role === "assistant" && Array.isArray(record.content)) {
		const text = record.content
			.flatMap((block: unknown) => {
				const part = block as { type?: unknown; text?: unknown } | null;
				return part?.type === "text" && typeof part.text === "string" ? [part.text] : [];
			})
			.join("");
		return { id, event: text.trim() ? { type: "text", text } : null };
	}

	return { id, event: null };
}

/** The parts of `--output-dir`'s export.json a response needs. */
export interface VibeExport {
	outcome: string;
	error: string | undefined;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function parseVibeExport(text: string): VibeExport | null {
	let raw: unknown;
	try { raw = JSON.parse(text); } catch { return null; }
	if (!raw || typeof raw !== "object") return null;
	const record = raw as { outcome?: unknown; error?: unknown; usage?: Record<string, unknown> | null };
	if (typeof record.outcome !== "string") return null;
	const error = typeof record.error === "string" ? record.error
		: record.error && typeof record.error === "object" && typeof (record.error as { message?: unknown }).message === "string"
			? (record.error as { message: string }).message
			: undefined;
	return {
		outcome: record.outcome,
		error,
		inputTokens: count(record.usage?.input_tokens),
		outputTokens: count(record.usage?.output_tokens),
		cachedInputTokens: count(record.usage?.cached_input_tokens),
	};
}
