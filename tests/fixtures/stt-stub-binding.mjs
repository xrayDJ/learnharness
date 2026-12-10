/**
 * Stub transcribe-cpp binding for the bridge protocol tests.
 *
 * Implements exactly the surface `src/server/stt/bridge.ts` uses, with a
 * scripted append-only `committed` text so the word-boundary framing is
 * observable without a native library or a real model. Feed N advances the
 * hypothesis; finalize() completes it.
 */

const SCRIPT = [
	"The quick",
	"The quick brown fo",
	"The quick brown fox",
	"The quick brown fox jumps",
];

function makeStream() {
	let feeds = 0;
	let finalized = false;
	const failAt = Number(process.env.LH_STT_STUB_FAIL_AT ?? 0);
	const committed = () => SCRIPT[Math.min(feeds, SCRIPT.length - 1)];
	return {
		async feed() {
			if (finalized) throw new Error("feed after finalize");
			feeds += 1;
			// Simulates a native fault mid-session (the child must keep the text).
			if (failAt && feeds === failAt) throw new Error("simulated native feed failure");
			return { revision: feeds, committedChanged: true, isFinal: false };
		},
		async finalize() {
			finalized = true;
			feeds = SCRIPT.length - 1;
			return { isFinal: true, revision: feeds, committedChanged: true };
		},
		get text() {
			return { full: committed(), committed: committed(), tentative: "" };
		},
		get state() {
			return finalized ? "finished" : "active";
		},
		reset() {},
	};
}

/** Offline decode: one text per clip, naming the samples and language it saw so
 *  the test can prove windowing (no gaps/overlap, under the model's limit). */
function makeOfflineSession() {
	let runs = 0;
	return {
		async run(pcm, options) {
			runs += 1;
			if (process.env.LH_STT_STUB_OFFLINE_FAIL_AT === String(runs)) throw new Error("simulated offline decode failure");
			return { text: `window${runs}-${pcm.length}-${options?.language ?? "none"}`, truncated: false, aborted: false };
		},
		// Small window so a test does not have to push 30 s of audio.
		limits: { effectiveMaxAudioMs: 2_000 },
		dispose() {},
	};
}

function makeModel(file) {
	const streaming = !file.includes("offline");
	return {
		arch: "parakeet",
		variant: file.includes("nemotron") ? "nemotron-3.5-asr-streaming-0.6b" : "tdt-0.6b-v3",
		roles: ["asr"],
		capabilities: {
			// A name containing "offline" reports a non-streaming model.
			supportsStreaming: streaming,
			nativeSampleRate: 16_000,
			// Deliberately narrower than the app's 105 codes, like a real model.
			languages: file.includes("nolang") ? [] : ["en-US", "it-IT"],
		},
		backend: "CPU",
		device: { name: "CPU", description: "stub device" },
		createSession() {
			if (!streaming) return makeOfflineSession();
			return {
				async stream() {
					return makeStream();
				},
				limits: { effectiveMaxAudioMs: 30_000 },
				dispose() {},
			};
		},
		dispose() {},
	};
}

export async function initialize() {}

export async function getAvailableBackendsAsync() {
	return [{ name: "CPU", kind: "cpu" }];
}

export function version() {
	return { version: "0.0.0-stub", commit: "stub", headerHash: "stub" };
}

export const TranscribeModel = {
	async load(file) {
		// The 0.5.2 build refuses a VAD model while reading capabilities.
		if (String(file).includes("vad")) {
			const error = new Error("reading capabilities: model does not serve the requested role (status 20)");
			error.name = "UnsupportedRole";
			throw error;
		}
		return makeModel(String(file));
	},
};
