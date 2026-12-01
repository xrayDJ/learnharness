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

function makeModel(file) {
	return {
		arch: "parakeet",
		variant: file.includes("nemotron") ? "nemotron-3.5-asr-streaming-0.6b" : "tdt-0.6b-v3",
		roles: ["asr"],
		capabilities: {
			// A name containing "offline" reports a non-streaming model.
			supportsStreaming: !file.includes("offline"),
			nativeSampleRate: 16_000,
			// Deliberately narrower than the app's 105 codes, like a real model.
			languages: ["en-US", "it-IT"],
		},
		backend: "CPU",
		device: { name: "CPU", description: "stub device" },
		createSession() {
			return {
				async stream() {
					return makeStream();
				},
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
