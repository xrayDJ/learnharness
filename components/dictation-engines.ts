"use client";

import { bridgeListenUrl, deepgramListenUrl, DICTATION_MAX_PCM_BYTES, DICTATION_ENGINES } from "@/src/core";
import type { DictationRunConfig } from "./dictation-preference";

export const DICTATION_KEYLESS = "Dictation needs a Deepgram key";
/** The bridge's fallback reason when the status route names none. */
export const DICTATION_NO_BRIDGE = "Dictation needs the local speech bridge on 127.0.0.1:8765";
export const WARM_TOKEN_TTL_MS = 3 * 60_000;
export type WarmMinter = { mint: () => Promise<string>; refresh: () => void };

export function createWarmMinter(mint: () => Promise<string>, now: () => number = Date.now, ttlMs = WARM_TOKEN_TTL_MS): WarmMinter {
	let warm: { p: Promise<string>; at: number } | null = null;
	const m: WarmMinter = {
		mint: () => {
			if (!warm || now() - warm.at > ttlMs) {
				const p = mint().catch((error: unknown) => {
					if (warm?.p === p) warm = null;
					throw error;
				});
				warm = { p, at: now() };
			}
			return warm.p;
		},
		refresh: () => { warm = null; m.mint().catch(() => {}); },
	};
	return m;
}

export class DictationSetupError extends Error {
	constructor(message: string, readonly row: string) { super(message); }
}

async function mintFreshToken(): Promise<string> {
	const res = await fetch("/api/stt/token");
	const data = await res.json() as { token?: string; message?: string };
	if (!res.ok || !data.token) {
		if (res.status === 503) throw new DictationSetupError(DICTATION_KEYLESS, "DEEPGRAM_API_KEY");
		throw new Error(data.message ?? `Deepgram token route ${res.status}`);
	}
	return data.token;
}
const warmTokens = createWarmMinter(mintFreshToken);
export const warmDeepgram = () => warmTokens.refresh();

/** One transport for one immutable recording. Only the recorder delivers text.
 * A transport that ends itself settles the same promise as an explicit Stop. */
export interface DictationSession {
	connect(): void;
	push(frame: Int16Array): void;
	finish(): void;
	cancel(): void;
	result: Promise<string>;
}
/** `committed` is only fired by streaming engines that produce text while
 * recording (the local bridge). Batch engines deliver their whole transcript
 * through `result` at Stop, and no engine does both. */
interface SessionEvents { ready(): void; limit(): void; committed?(text: string): void }

/** A terminal streaming failure can still carry finalized speech. Unlike
 * cancel, transport failure must deliver these words before rejecting Finish. */
export class DictationTransportError extends Error {
	constructor(readonly transcript: string, cause: unknown) {
		super(cause instanceof Error ? cause.message : "Deepgram connection lost", { cause });
	}
}

function completion() {
	let resolve!: (text: string) => void;
	let reject!: (error: unknown) => void;
	const result = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
	return { result, resolve, reject };
}

/** Deepgram wire protocol, token cache, reconnect and completion live here.
 * Socket opens only after the mic graph is live; startup speech is queued. */
function deepgramSession(config: DictationRunConfig, token: Promise<string>, events: SessionEvents): DictationSession {
	const done = completion();
	let socket: WebSocket | null = null;
	let pending: Int16Array[] = [];
	const finals: string[] = [];
	let ended = false;
	let stopping = false;
	let reconnects = 0;
	let safety: ReturnType<typeof setTimeout> | undefined;
	function close() {
		clearTimeout(safety);
		const ws = socket;
		socket = null;
		pending = [];
		try { ws?.close(); } catch {}
	}
	function settle(error?: unknown) {
		if (ended) return;
		ended = true;
		close();
		const text = finals.join(" ");
		if (error) done.reject(text ? new DictationTransportError(text, error) : error);
		else done.resolve(text);
	}
	function closeStream() {
		if (!socket || socket.readyState !== WebSocket.OPEN) return;
		try { socket.send(JSON.stringify({ type: "CloseStream" })); }
		catch { settle(new Error("Deepgram connection lost")); return; }
		clearTimeout(safety);
		safety = setTimeout(() => settle(), 3000);
	}
	function open(jwt: string) {
		if (ended) return;
		let ws: WebSocket;
		try { ws = new WebSocket(deepgramListenUrl(config.language), ["bearer", jwt]); }
		catch { settle(new Error("Could not connect to Deepgram")); return; }
		socket = ws;
		const live = () => !ended && socket === ws;
		ws.addEventListener("open", () => {
			if (!live()) return;
			try { for (const frame of pending) ws.send(frame); }
			catch { settle(new Error("Deepgram connection lost")); return; }
			pending = [];
			if (stopping) closeStream(); else events.ready();
		});
		ws.addEventListener("message", event => {
			if (!live()) return;
			try {
				const msg = JSON.parse(event.data as string);
				const text: unknown = msg.channel?.alternatives?.[0]?.transcript;
				if (msg.type === "Results" && msg.is_final && typeof text === "string" && text) finals.push(text);
			} catch { /* ignore non-transcript events */ }
		});
		ws.addEventListener("close", event => {
			if (!live()) return;
			if (event.code === 1000) { settle(); return; }
			socket = null;
			if (!stopping && reconnects++ < 1) {
				mintFreshToken().then(open).catch(() => settle(new Error("Deepgram reconnect failed")));
			} else settle(new Error(`Deepgram connection lost (${event.code})`));
		});
	}
	return {
		result: done.result,
		connect: () => { void token.then(open, settle); },
		push(frame) {
			if (ended || stopping) return;
			if (socket?.readyState === WebSocket.OPEN) {
				try { socket.send(frame); } catch { settle(new Error("Deepgram connection lost")); }
			} else { pending.push(frame); if (pending.length > 256) pending.shift(); }
		},
		finish() {
			if (ended || stopping) return;
			stopping = true;
			if (socket?.readyState === WebSocket.OPEN) closeStream();
			else if (!pending.length) settle();
			else safety = setTimeout(() => settle(new Error("Deepgram connection timed out")), 10_000);
		},
		cancel() { if (!ended) { ended = true; close(); done.resolve(""); } },
	};
}

/** The fork's local bridge (`src/server/stt/bridge.ts`) speaks the same
 * `Results` wire protocol as Deepgram, on loopback, so only the URL differs
 * from the twin above. No token and no reconnect: a loopback socket that dies
 * is a setup answer, not a transient outage. Every committed delta is delivered
 * live through `events.committed`, so `result` resolves "" and the recorder
 * re-appends nothing at teardown. */
function bridgeSession(config: DictationRunConfig, events: SessionEvents): DictationSession {
	const done = completion();
	let socket: WebSocket | null = null;
	let pending: Int16Array[] = [];
	let ended = false;
	let stopping = false;
	let safety: ReturnType<typeof setTimeout> | undefined;
	function close() {
		clearTimeout(safety);
		const ws = socket;
		socket = null;
		pending = [];
		try { ws?.close(); } catch {}
	}
	function settle(error?: unknown) {
		if (ended) return;
		ended = true;
		close();
		if (error) done.reject(error); else done.resolve("");
	}
	function sendEnd() {
		if (!socket || socket.readyState !== WebSocket.OPEN) return;
		try { socket.send(JSON.stringify({ type: "CloseStream" })); }
		catch { settle(new Error("Local bridge connection lost")); return; }
		clearTimeout(safety);
		safety = setTimeout(() => settle(new Error("Local bridge timed out")), 10_000);
	}
	return {
		result: done.result,
		connect() {
			if (ended) return;
			let ws: WebSocket;
			try { ws = new WebSocket(bridgeListenUrl(config.language)); }
			catch { settle(new Error("Could not reach the local bridge")); return; }
			socket = ws;
			const live = () => !ended && socket === ws;
			ws.addEventListener("open", () => {
				if (!live()) return;
				try { for (const frame of pending) ws.send(frame); }
				catch { settle(new Error("Local bridge connection lost")); return; }
				pending = [];
				if (stopping) sendEnd(); else events.ready();
			});
			ws.addEventListener("message", event => {
				if (!live()) return;
				try {
					const msg = JSON.parse(event.data as string);
					const text: unknown = msg.channel?.alternatives?.[0]?.transcript;
					if (msg.type === "Results" && msg.is_final && typeof text === "string" && text.trim()) events.committed?.(text);
				} catch { /* ignore non-transcript events */ }
			});
			ws.addEventListener("close", event => {
				if (!live()) return;
				if (event.code === 1000) { settle(); return; }
				socket = null;
				// 4400 is the bridge refusing a language the model cannot speak;
				// the sentence itself rides the server's status route.
				settle(new Error(event.code === 4400
					? "The local speech model does not speak that dictation language"
					: `Local bridge connection lost (${event.code})`));
			});
		},
		push(frame) {
			if (ended || stopping) return;
			if (socket?.readyState === WebSocket.OPEN) {
				try { socket.send(frame); } catch { settle(new Error("Local bridge connection lost")); }
			} else { pending.push(frame); if (pending.length > 256) pending.shift(); }
		},
		finish() {
			if (ended || stopping) return;
			stopping = true;
			if (socket?.readyState === WebSocket.OPEN) sendEnd();
			else if (!pending.length) settle();
			else safety = setTimeout(() => settle(new Error("Local bridge timed out")), 10_000);
		},
		cancel() { if (!ended) { ended = true; close(); done.resolve(""); } },
	};
}

function batchSession(config: DictationRunConfig, events: SessionEvents): DictationSession {
	const done = completion();
	const controller = new AbortController();
	let frames: Int16Array[] = [];
	let bytes = 0;
	let finishing = false;
	const label = DICTATION_ENGINES.find(engine => engine.id === config.engine)!.label;
	return {
		result: done.result,
		connect: events.ready,
		push(frame) {
			if (finishing || controller.signal.aborted) return;
			const remaining = DICTATION_MAX_PCM_BYTES - bytes;
			if (frame.byteLength > remaining) frame = frame.slice(0, remaining / 2);
			if (frame.length) { frames.push(frame); bytes += frame.byteLength; }
			if (bytes >= DICTATION_MAX_PCM_BYTES) events.limit();
		},
		finish() {
			if (finishing || controller.signal.aborted) return;
			finishing = true;
			const pcm = new Uint8Array(bytes);
			let offset = 0;
			for (const frame of frames) {
				pcm.set(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength), offset);
				offset += frame.byteLength;
			}
			frames = [];
			if (!pcm.length) { done.resolve(""); return; }
			void (async () => {
				try {
					const response = await fetch(`/api/stt/transcribe/${config.engine}`, {
						method: "POST", headers: { "Content-Type": "application/octet-stream", "x-dictation-config": encodeURIComponent(JSON.stringify(config)) },
						body: pcm, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]),
					});
					const body = await response.json() as { text?: unknown; message?: unknown };
					if (!response.ok || typeof body.text !== "string") throw new Error(typeof body.message === "string" ? body.message : `${label} transcription failed`);
					done.resolve(body.text);
				} catch (error) { done.reject(error); }
			})();
		},
		cancel() { frames = []; controller.abort(); done.resolve(""); },
	};
}

/** Refuse missing setup before opening the mic. No other engine is tried. */
export async function startDictationSession(config: DictationRunConfig, events: SessionEvents, signal: AbortSignal): Promise<DictationSession> {
	if (config.engine === "deepgram") {
		// Mint concurrently with mic initialization; the socket remains mic-gated.
		const token = warmTokens.mint();
		void token.catch(() => {});
		return deepgramSession(config, token, events);
	}
	if (config.engine === "parakeet") {
		const response = await fetch("/api/stt/local", { signal });
		const status = await response.json() as { model?: { state?: string } };
		if (!response.ok || status.model?.state !== "ready") throw new DictationSetupError("Download the Parakeet speech model", "dictation");
	} else if (config.engine === "bridge") {
		// The bridge reports its own answers (runtime prefix, model scan, backend)
		// so a missing setup names the reason instead of a dead socket.
		const response = await fetch("/api/dictation/status", { signal });
		const status = await response.json() as { available?: boolean; error?: string | null };
		if (!response.ok) throw new Error("Could not check the local speech bridge");
		if (!status.available) throw new DictationSetupError(status.error ?? DICTATION_NO_BRIDGE, "dictation");
		return bridgeSession(config, events);
	} else if (config.engine === "custom") {
		if (!config.customBaseUrl || !config.customModel) throw new DictationSetupError("Set up the transcription server", "dictation");
	} else {
		const keyId = config.engine === "openai" ? "OPENAI_API_KEY" : "GROQ_API_KEY";
		const response = await fetch("/api/keys", { signal });
		const body = await response.json() as { keys?: { id: string; present: boolean }[] };
		if (!response.ok || !Array.isArray(body.keys)) throw new Error("Could not check dictation credentials");
		if (!body.keys.some(key => key.id === keyId && key.present)) throw new DictationSetupError(`Dictation needs ${config.engine === "openai" ? "an OpenAI" : "a Groq"} API key`, "dictation");
	}
	return batchSession(config, events);
}
