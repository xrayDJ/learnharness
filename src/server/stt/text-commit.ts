/**
 * Committed-delta framing for the local STT bridge.
 *
 * The streaming model commits text in pieces that can end mid-word ("con"),
 * continuing in the next delta ("tain"). The renderer inserts a space between
 * transcript messages, so emitting a piece verbatim surfaces "con tain".
 *
 * Holding the trailing token back until the next delta shows whether it was
 * continued (no leading space) or complete (leading space) keeps every emitted
 * message on a word boundary. Costs one batch of latency on the last word.
 */

export interface DeltaFrame {
	/** Word-boundary text to send now; empty when the whole delta is mid-word. */
	emit: string;
	/** Trailing token to carry into the next delta. */
	pending: string;
}

export function splitCommittedDelta(pending: string, text: string): DeltaFrame {
	const joined = pending + text;
	// Ends on whitespace: nothing is mid-word, so all of it is safe to send.
	if (/\s$/.test(joined)) return { emit: joined.trimEnd(), pending: "" };
	const match = joined.match(/^(.*\s)(\S+)$/s);
	// No whitespace at all: still mid-token, emit nothing yet.
	if (!match) return { emit: "", pending: joined };
	return { emit: (match[1] as string).trimEnd(), pending: match[2] as string };
}
