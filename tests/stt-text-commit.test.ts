import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { splitCommittedDelta } from "../src/server/stt/text-commit.ts";

/**
 * The renderer puts a space between transcript messages, so every emitted frame
 * must end on a word boundary. These are the shapes the streaming model
 * actually produced during the 0.5.2 probe.
 */
describe("committed-delta framing", () => {
	it("holds a token that may still be mid-word", () => {
		assert.deepEqual(splitCommittedDelta("", "con"), { emit: "", pending: "con" });
		assert.deepEqual(splitCommittedDelta("con", "tain"), { emit: "", pending: "contain" });
		// The next delta proves the word complete: emit it whole, hold the new tail.
		assert.deepEqual(splitCommittedDelta("contain", "er "), { emit: "container", pending: "" });
	});

	it("emits everything before the last token of a multi-word delta", () => {
		assert.deepEqual(splitCommittedDelta("", "The quick brown fo"), {
			emit: "The quick brown",
			pending: "fo",
		});
	});

	it("sends the whole delta when it ends on whitespace", () => {
		assert.deepEqual(splitCommittedDelta("", "hello world "), { emit: "hello world", pending: "" });
		assert.deepEqual(splitCommittedDelta("fox", " jumps "), { emit: "fox jumps", pending: "" });
	});

	it("never emits a leading or trailing space, and never splits a word", () => {
		const deltas = ["The quick", " brown fo", "x", " jumps"];
		let pending = "";
		const emitted: string[] = [];
		for (const delta of deltas) {
			const frame = splitCommittedDelta(pending, delta);
			pending = frame.pending;
			if (frame.emit) emitted.push(frame.emit);
		}
		assert.deepEqual(emitted, ["The", "quick brown", "fox"]);
		assert.equal(pending, "jumps");
		for (const message of emitted) {
			assert.equal(message, message.trim());
			assert.doesNotMatch(message, /  /);
		}
	});

	it("keeps punctuation and non-latin text intact", () => {
		// A delta that does not end on whitespace keeps its last token back.
		assert.deepEqual(splitCommittedDelta("", "ok,"), { emit: "", pending: "ok," });
		assert.deepEqual(splitCommittedDelta("ok,", " done."), { emit: "ok,", pending: "done." });
		assert.deepEqual(splitCommittedDelta("done.", " Next"), { emit: "done.", pending: "Next" });
		assert.deepEqual(splitCommittedDelta("", "日本語のテキスト "), { emit: "日本語のテキスト", pending: "" });
	});

	it("treats an empty delta as nothing to send", () => {
		assert.deepEqual(splitCommittedDelta("", ""), { emit: "", pending: "" });
		assert.deepEqual(splitCommittedDelta("held", ""), { emit: "", pending: "held" });
	});
});
