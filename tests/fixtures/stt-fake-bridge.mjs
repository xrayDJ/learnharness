/**
 * Fake bridge child for the supervisor tests (tests/stt-supervisor.test.ts).
 *
 * Implements exactly the stdout protocol `src/server/stt/bridge.ts` documents —
 * one JSON object per line — and nothing native: no model, no port, no
 * libtranscribe. That keeps the supervisor's real behaviour (line framing, exit
 * code and signal, backoff, shutdown) under test without a provider install or
 * a GGUF, and lets a death be scripted instead of caused.
 *
 * Modes via LH_STT_TEST_MODE:
 *   ready       (default) one `ready` line, then stay alive
 *   crash-once  `ready`, then die from SIGSEGV the FIRST run only (marker file)
 *   config      fatal error, exit 2 — the child's configuration exit
 *   listen      fatal error, exit 3 — the child's port-already-bound exit
 *   events      rejections + language-refused + a non-fatal fault, then `ready`
 *
 * LH_STT_TEST_PID_FILE records the pid so a test can prove the child died.
 */
import { existsSync, writeFileSync } from "node:fs";

const mode = process.env.LH_STT_TEST_MODE ?? "ready";

// The supervisor hands its decision over as one env value; recording it lets a
// test feed the VERY SAME string to the real child's plan reader.
if (process.env.LH_STT_TEST_PLAN_FILE) writeFileSync(process.env.LH_STT_TEST_PLAN_FILE, process.env.LH_STT_PLAN ?? "");

function emit(event) {
	process.stdout.write(`${JSON.stringify(event)}\n`);
}

if (mode === "config") {
	emit({ type: "error", fatal: true, reason: "no streaming ASR model in /tmp/nowhere" });
	process.exit(2);
}

if (mode === "listen") {
	emit({ type: "error", fatal: true, reason: "port 8765 is already in use (another bridge or a foreign process)" });
	process.exit(3);
}

if (mode === "events") {
	emit({
		type: "rejections",
		items: [{
			path: "/models/silero-vad.gguf",
			reason: "arch silero_vad serves roles [vad] and streaming is off; dictation needs a streaming ASR model",
		}],
	});
	emit({ type: "language-refused", requested: "af", reason: "the model does not advertise language af" });
	emit({ type: "error", fatal: false, reason: "native feed failed; kept the transcript" });
}

if (process.env.LH_STT_TEST_PID_FILE) writeFileSync(process.env.LH_STT_TEST_PID_FILE, String(process.pid));

emit({
	type: "ready",
	port: 8765,
	model: { path: "/models/fake.gguf", arch: "parakeet", variant: "fake-streaming", streaming: true },
	backend: "Vulkan0",
	device: { name: "Fake GPU", description: "test device" },
	devices: [{ name: "Vulkan0", kind: "gpu" }],
	library: { version: "0.5.2", commit: "test", headerHash: "d550d6960224e260" },
	sampleRate: 16_000,
});

if (mode === "crash-once") {
	const marker = process.env.LH_STT_TEST_MARKER ?? "";
	setTimeout(() => {
		// One crash only: the second child (marker present) must stay up, which
		// is how "exactly one respawn" becomes observable.
		if (!marker || existsSync(marker)) return;
		writeFileSync(marker, String(process.pid));
		process.kill(process.pid, "SIGSEGV");
	}, 20);
}

setInterval(() => {}, 1000);
