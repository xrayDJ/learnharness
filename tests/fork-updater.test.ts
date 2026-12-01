import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

/**
 * Decision 23 (docs/local-stt-implementation-plan.md): the installed fork app
 * never updates itself. The baked feed is the original author's GitHub
 * Releases, so a working updater would replace this build, dictation and all,
 * with upstream's next release. Users pull and rerun `scripts/local.sh setup`.
 * The upstream updater suite (`tests/automatic-updates.test.ts`) is skipped for
 * the same reason; this pins that the switch-off is still in place.
 */

const main = readFileSync(new URL("../electron/main.cjs", import.meta.url), "utf8");

describe("fork: self-update is off", () => {
	it("setupAutoUpdater reports disabled and returns before loading electron-updater", () => {
		const start = main.indexOf("function setupAutoUpdater() {");
		assert.ok(start >= 0, "setupAutoUpdater exists");
		const body = main.slice(start, main.indexOf("\n}\n", start));
		const disabled = body.indexOf('reportUpdateStatus("disabled"); return;');
		const loaded = body.indexOf('require("electron-updater")');
		assert.ok(disabled >= 0, "the fork's unconditional disabled return is present");
		assert.ok(loaded > disabled, "it comes before electron-updater is required");
		assert.match(body.slice(0, disabled), /pull and rerun scripts\/local\.sh setup/);
		// Nothing but comments and the log line precede it: no condition can skip it.
		const before = body.slice(body.indexOf("{") + 1, disabled).replace(/\/\/[^\n]*/g, "").trim();
		assert.match(before, /^log\("[^"]*"\);$/);
	});
});
