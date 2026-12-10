/**
 * The supervised dictation bridge (child process).
 *
 * Owns everything native: imports the transcribe-cpp binding from the runtime
 * prefix, loads one ASR model, and speaks the loopback WebSocket the
 * renderer already consumes (`ws://127.0.0.1:8765/listen?language=…`). The Next
 * server only spawns and watches this process, so a `SIGSEGV` in ggml costs one
 * respawn instead of the app.
 *
 * Why a child and not the server: `libtranscribe` + ggml backends run on worker
 * threads and can fault in native code; the renderer's audio must never be able
 * to take the teaching loop down with it.
 *
 * Protocol on stdout — one JSON object per line, for the supervisor:
 *   {"type":"ready", model, backend, device, library, port}
 *   {"type":"rejections", items:[{path, reason}]}       candidates not usable
 *   {"type":"session", phase:"start"|"end", language}   for logs/diagnostics
 *   {"type":"error", reason, fatal}                     fatal exits after this
 * Exit codes: 0 clean, 2 configuration error (do NOT respawn), 3 listen failure.
 *
 * Runs on Node's native type stripping (dev: node 24; packaged: the Electron
 * node via ELECTRON_RUN_AS_NODE), so it shares runtime.ts/models.ts with the
 * server instead of duplicating their policy.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { bindingProbe, selectModel } from "./models.ts";
import { resolveLocale } from "./locales.ts";
import { bindingEntry, modelsDir, resolveRuntime, STT_BACKENDS, type SttBackend } from "./runtime.ts";
import { splitCommittedDelta } from "./text-commit.ts";

const SAMPLE_RATE = 16_000;
/** 100 ms of audio — the cadence the 0.5.2 Vulkan probe verified end to end. */
const CHUNK_SAMPLES = 1_600;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const DEFAULT_PORT = 8765;
/** Configuration errors are permanent: the supervisor must not respawn them. */
export const EXIT_CONFIG = 2;
export const EXIT_LISTEN = 3;

export interface BridgePlan {
	bindingEntry: string;
	env: { TRANSCRIBE_LIBRARY?: string };
	backend: SttBackend;
	modelsDir: string;
	modelOverride: string | null;
	port: number;
}

/** The slice of the transcribe-cpp surface this bridge uses. */
interface TranscribeModelHandle {
	arch: string;
	variant: string;
	roles: readonly string[];
	capabilities: { supportsStreaming: boolean; nativeSampleRate: number; languages?: readonly string[] };
	device: { name: string; description?: string };
	backend: string;
	createSession(): TranscribeSession;
	dispose(): void;
}

interface TranscribeSession {
	stream(options: { commitPolicy: "stable_prefix"; language: string }): Promise<TranscribeStream>;
	/** Offline decode of one clip: the path for a model without streaming. */
	run(pcm: Float32Array, options: { language?: string }): Promise<{ text: string; truncated: boolean }>;
	/** `effectiveMaxAudioMs` bounds one offline clip; the bridge windows below it. */
	readonly limits: { effectiveMaxAudioMs: number };
	dispose(): void;
}

interface TranscribeStream {
	feed(pcm: Float32Array): Promise<{ revision: number; committedChanged: boolean }>;
	finalize(): Promise<{ isFinal: boolean }>;
	readonly text: { full: string; committed: string; tentative: string };
	readonly state: string;
	reset(): void;
}

interface BindingApi {
	initialize(): Promise<void>;
	getAvailableBackendsAsync(): Promise<Array<{ name: string; kind: string }>>;
	version(): { version: string; commit: string; headerHash: string };
	TranscribeModel: {
		load(file: string, options: { backend: SttBackend }): Promise<TranscribeModelHandle>;
	};
}

function emit(event: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(event)}\n`);
}

/** Read the plan the supervisor hands over, or resolve one from the environment. */
export function planFromEnvironment(env: Record<string, string | undefined>): BridgePlan {
	const raw = env.LH_STT_PLAN;
	if (raw) {
		const parsed = JSON.parse(raw) as Partial<BridgePlan>;
		if (typeof parsed.bindingEntry !== "string" || typeof parsed.modelsDir !== "string") {
			throw new Error("LH_STT_PLAN needs bindingEntry and modelsDir");
		}
		if (!(STT_BACKENDS as readonly string[]).includes(parsed.backend ?? "")) {
			throw new Error(`LH_STT_PLAN backend must be one of ${STT_BACKENDS.join(", ")}`);
		}
		return {
			bindingEntry: parsed.bindingEntry,
			env: parsed.env ?? {},
			backend: parsed.backend as SttBackend,
			modelsDir: parsed.modelsDir,
			modelOverride: parsed.modelOverride ?? null,
			port: parsed.port ?? DEFAULT_PORT,
		};
	}
	// Manual run (docs/local-stt-implementation-plan.md): LH_DATA_DIR, or ./data.
	const dataDir = env.LH_DATA_DIR ?? path.join(process.cwd(), "data");
	const resolution = resolveRuntime({ env, dataDir });
	if (!resolution.plan) {
		throw new Error(resolution.rejections.map((item) => `${item.path}: ${item.reason}`).join("; "));
	}
	return {
		bindingEntry: resolution.plan.bindingEntry,
		env: resolution.plan.env,
		backend: resolution.plan.backend,
		modelsDir: modelsDir(dataDir),
		modelOverride: env.LH_STT_MODEL ?? null,
		port: DEFAULT_PORT,
	};
}

function acceptKey(key: string): string {
	return createHash("sha1").update(key + WS_GUID).digest("base64");
}

function wsSend(socket: Duplex, opcode: number, payload: Buffer): void {
	const len = payload.length;
	let head: Buffer;
	if (len < 126) {
		head = Buffer.from([0x80 | opcode, len]);
	} else if (len < 65_536) {
		head = Buffer.alloc(4);
		head[0] = 0x80 | opcode;
		head[1] = 126;
		head.writeUInt16BE(len, 2);
	} else {
		head = Buffer.alloc(10);
		head[0] = 0x80 | opcode;
		head[1] = 127;
		head.writeBigUInt64BE(BigInt(len), 2);
	}
	socket.write(Buffer.concat([head, payload]));
}

function wsClose(socket: Duplex, code: number): void {
	const payload = Buffer.alloc(2);
	payload.writeUInt16BE(code, 0);
	try {
		wsSend(socket, 0x8, payload);
	} catch {
		// The peer may already be gone; closing the socket is the real work.
	}
	socket.end();
}

/** The Deepgram-shaped message the renderer parses (`msg.channel.alternatives[0]`). */
function resultMessage(transcript: string): string {
	return JSON.stringify({
		type: "Results",
		channel_index: [0, 1],
		duration: 0,
		start: 0,
		is_final: true,
		speech_final: true,
		channel: { alternatives: [{ transcript, confidence: 1, words: [] }] },
	});
}

function int16ToFloat32(pcm: Buffer): Float32Array {
	const samples = Math.floor(pcm.length / 2);
	const out = new Float32Array(samples);
	for (let i = 0; i < samples; i++) out[i] = pcm.readInt16LE(i * 2) / 32768;
	return out;
}

/* Offline decode policy, shared with the managed Parakeet worker: never send a
 * clip the model cannot take, never decode silence, and never cut a word at a
 * window edge (`splitAtQuietPoints` picks the quietest frame near it). */
const MAX_OFFLINE_SECONDS = 30;
const MIN_OFFLINE_SECONDS = 0.3;
const MIN_PEAK = 0.01;

/** Upstream's splitter is plain CJS shared with the sherpa worker; reusing it
 *  keeps one cut policy instead of a second implementation here. */
const require = createRequire(import.meta.url);
const { splitAtQuietPoints } = require("../local-stt/split.cjs") as {
	splitAtQuietPoints(samples: Float32Array, sampleRate: number, maxSeconds?: number): Array<[number, number]>;
};

/** Offline decode skips clips shorter than the model's minimum or silent. */
function audible(samples: Float32Array): boolean {
	if (samples.length < MIN_OFFLINE_SECONDS * SAMPLE_RATE) return false;
	for (const sample of samples) if (Math.abs(sample) >= MIN_PEAK) return true;
	return false;
}

/** One contiguous window from the buffered chunks. */
function joinAudio(chunks: readonly Float32Array[], samples: number): Float32Array {
	const out = new Float32Array(samples);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

interface Session {
	socket: Duplex;
	model: TranscribeModelHandle;
	talk: TranscribeSession | null;
	stream: TranscribeStream | null;
	/** False when the model reports no streaming support: decode in windows. */
	streaming: boolean;
	language: string;
	/** Language passed to an offline decode, or null when the model advertises
	 *  none. Probed 2026-12-10 against parakeet-tdt-0.6b-v3 Q8: `run()` rejects a
	 *  seeded locale it never advertised with UnsupportedRequest/"unsupported
	 *  language", so a model with no language list is asked for its default. */
	modelLanguage: string | null;
	pcm: Buffer;
	/** Buffered mono float32 chunks for the offline window decode. */
	audio: Float32Array[];
	audioSamples: number;
	/** Window length in samples, below the model's own clip limit. */
	windowSamples: number;
	pending: string;
	committed: string;
	queue: Promise<void>;
	closed: boolean;
	fragment: Buffer[];
	fragmentOpcode: number;
}

async function run(): Promise<void> {
	const plan = planFromEnvironment(process.env);
	for (const [key, value] of Object.entries(plan.env)) {
		if (value) process.env[key] = value; // must precede the binding's dlopen
	}

	const binding = (await import(pathToFileURL(plan.bindingEntry).href)) as BindingApi;
	await binding.initialize();
	const devices = await binding.getAvailableBackendsAsync();

	const probe = bindingProbe(binding.TranscribeModel, plan.backend);

	const selection = await selectModel({
		dir: plan.modelsDir,
		override: plan.modelOverride ?? undefined,
		probe,
	});
	if (selection.model) emit({ type: "rejections", items: selection.rejections });
	if (!selection.model) {
		emit({
			type: "error",
			fatal: true,
			reason: selection.rejections.map((item) => `${item.path}: ${item.reason}`).join("; ") ||
				`no ASR model in ${plan.modelsDir}`,
		});
		process.exit(EXIT_CONFIG);
	}

	const model = await binding.TranscribeModel.load(selection.model.path, { backend: plan.backend });
	const library = binding.version();

	const server = createServer((_request, response) => {
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("learnharness local stt bridge\n");
	});

	let active: Session | null = null;

	const settle = (session: Session, code: number): void => {
		if (session.closed) return;
		session.closed = true;
		if (active === session) active = null;
		try {
			session.stream?.reset();
		} catch {
			// A stream already torn down by a native fault has nothing to reset.
		}
		session.talk?.dispose();
		wsClose(session.socket, code);
		emit({ type: "session", phase: "end", language: session.language });
	};

	/** Send committed text, framed on word boundaries (see text-commit.ts). */
	const publish = (committed: string, session: Session): void => {
		if (session.closed || committed.length <= session.committed.length) return;
		const delta = committed.slice(session.committed.length);
		session.committed = committed;
		const frame = splitCommittedDelta(session.pending, delta);
		session.pending = frame.pending;
		if (frame.emit) sendResult(session, frame.emit);
	};

	const sendResult = (session: Session, transcript: string): void => {
		if (!transcript) return;
		try {
			wsSend(session.socket, 0x1, Buffer.from(resultMessage(transcript)));
		} catch {
			// Peer vanished mid-run: the socket handlers settle the session.
		}
	};

	/** Offline decode of one clip, published as one complete delta. The
	 *  committed-prefix framer is a streaming concern: a finished clip's text
	 *  needs no word-boundary hold, so it goes out whole. */
	const decode = (session: Session, pcm: Float32Array): void => {
		if (!audible(pcm)) return;
		session.queue = session.queue.then(async () => {
			if (session.closed || !session.talk) return;
			const result = await session.talk.run(pcm, session.modelLanguage ? { language: session.modelLanguage } : {});
			const text = result.text.trim();
			if (!text) return;
			session.committed = session.committed ? `${session.committed} ${text}` : text;
			sendResult(session, text);
		}).catch((error: unknown) => fail(session, error));
	};

	/** Cut finished windows out of the buffer while it exceeds one window,
	 *  keeping the trailing range so a word cut at the edge is decoded next. */
	const dispatchWindows = (session: Session): void => {
		while (session.audioSamples > session.windowSamples) {
			const joined = joinAudio(session.audio, session.audioSamples);
			const ranges = splitAtQuietPoints(joined, SAMPLE_RATE, session.windowSamples / SAMPLE_RATE);
			if (ranges.length < 2) break;
			for (const [start, end] of ranges.slice(0, -1)) decode(session, joined.slice(start, end));
			const keep = ranges[ranges.length - 1]!;
			const tail = joined.slice(keep[0], keep[1]);
			session.audio = tail.length > 0 ? [tail] : [];
			session.audioSamples = tail.length;
		}
	};

	const pump = (session: Session): void => {
		while (session.pcm.length >= CHUNK_SAMPLES * 2) {
			const slice = session.pcm.subarray(0, CHUNK_SAMPLES * 2);
			session.pcm = session.pcm.subarray(CHUNK_SAMPLES * 2);
			const chunk = int16ToFloat32(slice);
			if (!session.streaming) {
				session.audio.push(chunk);
				session.audioSamples += chunk.length;
				dispatchWindows(session);
				continue;
			}
			session.queue = session.queue.then(async () => {
				if (session.closed || !session.stream) return;
				await session.stream.feed(chunk);
				publish(session.stream.text.committed, session);
			}).catch((error: unknown) => fail(session, error));
		}
	};

	const flushAudio = (session: Session): void => {
		if (session.pcm.length < 2) return;
		const chunk = int16ToFloat32(session.pcm);
		session.pcm = Buffer.alloc(0);
		if (!session.streaming) {
			session.audio.push(chunk);
			session.audioSamples += chunk.length;
			return;
		}
		session.queue = session.queue.then(async () => {
			if (session.closed || !session.stream) return;
			await session.stream.feed(chunk);
			publish(session.stream.text.committed, session);
		}).catch((error: unknown) => fail(session, error));
	};

	const finish = (session: Session): void => {
		flushAudio(session);
		if (!session.streaming) {
			// The decode is queued, so the close below lands after its delta.
			if (session.audioSamples > 0) decode(session, joinAudio(session.audio, session.audioSamples));
			session.audio = [];
			session.audioSamples = 0;
			session.queue = session.queue.then(async () => {
				if (session.closed) return;
				const rest = session.pending.trim();
				session.pending = "";
				if (rest) sendResult(session, rest);
				settle(session, 1000);
			}).catch((error: unknown) => fail(session, error));
			return;
		}
		session.queue = session.queue.then(async () => {
			if (session.closed || !session.stream) return;
			await session.stream.finalize();
			publish(session.stream.text.committed, session);
			const rest = session.pending.trim();
			session.pending = "";
			if (rest) sendResult(session, rest);
			settle(session, 1000);
		}).catch((error: unknown) => fail(session, error));
	};

	const fail = (session: Session, error: unknown): void => {
		const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		// Owner decision (2026-12-01): a native fault ends the session the way a
		// normal end does — close 1000 after flushing what was already committed —
		// so the renderer finalizes and the user keeps their words. The failure
		// itself is reported on the event stream, not by dropping the transcript.
		emit({ type: "error", fatal: false, reason, language: session.language });
		const rest = session.pending.trim();
		session.pending = "";
		if (rest) sendResult(session, rest);
		settle(session, 1000);
	};

	server.on("upgrade", (request, rawSocket: Duplex, _head: Buffer) => {
		const socket = rawSocket as Socket;
		const key = request.headers["sec-websocket-key"];
		if (typeof key !== "string" || active) {
			socket.destroy();
			return;
		}
		// One dictation at a time: two captures would interleave into one stream.
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const locale = resolveLocale(url.searchParams.get("language"), model.capabilities.languages ?? []);
		const offered = request.headers["sec-websocket-protocol"];
		const subprotocol = typeof offered === "string" ? offered.split(",")[0]?.trim() : "";

		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\n" +
				"Upgrade: websocket\r\n" +
				"Connection: Upgrade\r\n" +
				`Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
				// Only echo a subprotocol the client actually offered: answering
				// with an unrequested one fails the handshake in strict clients.
				(subprotocol ? `Sec-WebSocket-Protocol: ${subprotocol}\r\n` : "") +
				"\r\n",
		);
		socket.setNoDelay(true);

		if (!locale.ok) {
			// Refuse rather than substitute (owner decision, 2026-12-01): the
			// renderer understands only close codes, so 4400 marks "language not
			// supported" and the sentence rides the event stream for the status
			// route. No session is taken, so the bridge stays usable afterwards.
			emit({ type: "language-refused", requested: locale.requested, reason: locale.reason });
			wsClose(socket, 4400);
			return;
		}
		const language = locale.language;

		const talk = model.createSession();
		// `effectiveMaxAudioMs` is the model's clip limit (0 = not advertised, as
		// both probed ggufs report); never exceed it, and never exceed the shared
		// 30 s policy even when the model allows more.
		const maxClipMs = talk.limits.effectiveMaxAudioMs > 0 ? talk.limits.effectiveMaxAudioMs : MAX_OFFLINE_SECONDS * 1000;
		const windowSamples = Math.max(CHUNK_SAMPLES, Math.floor(Math.min(MAX_OFFLINE_SECONDS * 1000, maxClipMs) * SAMPLE_RATE / 1000));

		const session: Session = {
			socket,
			model,
			talk,
			stream: null,
			streaming: model.capabilities.supportsStreaming,
			language,
			modelLanguage: (model.capabilities.languages ?? []).length > 0 ? language : null,
			pcm: Buffer.alloc(0),
			audio: [],
			audioSamples: 0,
			windowSamples,
			pending: "",
			committed: "",
			queue: Promise.resolve(),
			closed: false,
			fragment: [],
			fragmentOpcode: 0,
		};
		active = session;
		emit({ type: "session", phase: "start", language, streaming: session.streaming });

		if (session.streaming) {
			session.queue = talk.stream({ commitPolicy: "stable_prefix", language })
				.then((stream) => {
					session.stream = stream;
					pump(session);
				})
			.catch((error: unknown) => fail(session, error));
		}

		let buffer = Buffer.alloc(0);
		socket.on("data", (incoming: Buffer) => {
			buffer = Buffer.concat([buffer, incoming]);
			for (;;) {
				if (buffer.length < 2) return;
				const b0 = buffer[0] as number;
				const b1 = buffer[1] as number;
				const fin = (b0 & 0x80) !== 0;
				const opcode = b0 & 0x0f;
				const masked = (b1 & 0x80) !== 0;
				let length = b1 & 0x7f;
				let offset = 2;
				if (length === 126) {
					if (buffer.length < 4) return;
					length = buffer.readUInt16BE(2);
					offset = 4;
				} else if (length === 127) {
					if (buffer.length < 10) return;
					length = Number(buffer.readBigUInt64BE(2));
					offset = 10;
				}
				if (masked) offset += 4;
				if (buffer.length < offset + length) return;
				let payload = buffer.subarray(offset, offset + length);
				if (masked) {
					const mask = buffer.subarray(offset - 4, offset);
					const unmasked = Buffer.alloc(length);
					for (let i = 0; i < length; i++) unmasked[i] = (payload[i] as number) ^ (mask[i % 4] as number);
					payload = unmasked;
				}
				buffer = buffer.subarray(offset + length);

				if (opcode === 0x8) {
					settle(session, 1000);
					return;
				}
				if (opcode === 0x9) {
					wsSend(socket, 0xa, payload);
					continue;
				}
				if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) continue;

				let data: Buffer;
				let op: number;
				if (opcode === 0x0) {
					session.fragment.push(payload);
					if (!fin) continue;
					data = session.fragment.length === 1
						? (session.fragment[0] as Buffer)
						: Buffer.concat(session.fragment);
					op = session.fragmentOpcode;
					session.fragment = [];
				} else if (!fin) {
					session.fragmentOpcode = opcode;
					session.fragment = [payload];
					continue;
				} else {
					data = payload;
					op = opcode;
				}

				if (op === 0x1) {
					if (data.length === 0) continue;
					let message: { type?: string };
					try {
						message = JSON.parse(data.toString("utf8")) as { type?: string };
					} catch {
						continue;
					}
					if (message.type === "CloseStream") finish(session);
				} else {
					session.pcm = Buffer.concat([session.pcm, data]);
					// A streaming model buffers in `pcm` until its stream opens; an
					// offline one buffers into windows and never has a stream.
					if (!session.streaming || session.stream) pump(session);
				}
			}
		});
		socket.on("error", () => settle(session, 1011));
		// A peer that disappears without a close frame (renderer crash, window
		// teardown, dev reload) sends FIN, which fires "end" and — on an upgrade
		// socket — never "close". Without this handler the session stays active
		// and the one-session gate refuses every later dictation until restart.
		socket.on("end", () => settle(session, 1000));
		socket.on("close", () => settle(session, 1000));
	});

	server.on("error", (error: NodeJS.ErrnoException) => {
		emit({
			type: "error",
			fatal: true,
			reason: error.code === "EADDRINUSE"
				? `port ${plan.port} is already in use (another bridge or a foreign process)`
				: `${error.name}: ${error.message}`,
		});
		process.exit(EXIT_LISTEN);
	});

	server.listen(plan.port, "127.0.0.1", () => {
		emit({
			type: "ready",
			port: plan.port,
			model: selection.model && {
				path: selection.model.path,
				arch: selection.model.arch,
				variant: selection.model.variant,
				streaming: selection.model.streaming,
			},
			backend: model.backend,
			device: { name: model.device.name, description: model.device.description ?? "" },
			devices,
			library,
			sampleRate: SAMPLE_RATE,
		});
	});
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === entry) {
	run().catch((error: unknown) => {
		emit({
			type: "error",
			fatal: true,
			reason: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
		});
		process.exit(EXIT_CONFIG);
	});
}
