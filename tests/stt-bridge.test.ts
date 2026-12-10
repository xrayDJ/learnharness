import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Protocol tests for the supervised bridge child, driven through a stub binding
 * (`tests/fixtures/stt-stub-binding.mjs`) so no native library or real model is
 * involved. They pin the wire contract the renderer depends on: Results shape,
 * word-boundary framing, one session at a time, close 1000, and the
 * configuration-error exit that must NOT be respawned.
 */

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BRIDGE = path.join(ROOT, "src", "server", "stt", "bridge.ts");
const STUB = path.join(ROOT, "tests", "fixtures", "stt-stub-binding.mjs");

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

function modelDir(entries: Record<string, string> = { "nemotron-stub.gguf": "stub" }): string {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-stt-models-"));
	for (const [name, contents] of Object.entries(entries)) writeFileSync(path.join(dir, name), contents);
	return dir;
}

interface Bridge {
	child: ChildProcessWithoutNullStreams;
	events: Array<Record<string, unknown>>;
	waitFor(type: string, timeoutMs?: number): Promise<Record<string, unknown>>;
	exit: Promise<number | null>;
	stop(): void;
}

function startBridge(options: { modelsDir: string; port: number; planEnv?: Record<string, string> }): Bridge {
	const events: Array<Record<string, unknown>> = [];
	const waiters: Array<{ type: string; resolve: (event: Record<string, unknown>) => void }> = [];
	// Never inherit a stale LH_STT_* override from the developer's shell.
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith("LH_STT")) delete env[key];
	env.LH_STT_PLAN = JSON.stringify({
		bindingEntry: STUB,
		env: options.planEnv ?? {},
		backend: "auto",
		modelsDir: options.modelsDir,
		port: options.port,
	});
	const child = spawn(process.execPath, [BRIDGE], { env }) as ChildProcessWithoutNullStreams;

	const exit = new Promise<number | null>((resolve) => child.on("exit", resolve));

	let buffer = "";
	child.stdout.on("data", (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			try {
				const event = JSON.parse(line) as Record<string, unknown>;
				events.push(event);
				for (const waiter of [...waiters]) {
					if (waiter.type !== event.type) continue;
					waiters.splice(waiters.indexOf(waiter), 1);
					waiter.resolve(event);
				}
			} catch {
				// Native libraries may print to stdout; ignore unparsable lines.
			}
			index = buffer.indexOf("\n");
		}
	});

	return {
		child,
		events,
		exit,
		waitFor(type, timeoutMs = 15_000) {
			const seen = events.find((event) => event.type === type);
			if (seen) return Promise.resolve(seen);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error(`timed out waiting for ${type}; saw ${JSON.stringify(events)}`)),
					timeoutMs,
				);
				waiters.push({
					type,
					resolve: (event) => {
						clearTimeout(timer);
						resolve(event);
					},
				});
			});
		},
		stop() {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		},
	};
}

interface Client {
	messages: string[];
	closeCode: Promise<number>;
	send(frame: Uint8Array | string): void;
}

async function connect(port: number, language = "en"): Promise<Client> {
	const socket = new WebSocket(`ws://127.0.0.1:${port}/listen?language=${language}`);
	socket.binaryType = "arraybuffer";
	const messages: string[] = [];
	let resolveClosed: (code: number) => void = () => {};
	const closeCode = new Promise<number>((resolve) => {
		resolveClosed = resolve;
	});
	socket.addEventListener("message", (event) => {
		const parsed = JSON.parse(String(event.data)) as {
			channel?: { alternatives?: Array<{ transcript?: string }> };
		};
		const transcript = parsed.channel?.alternatives?.[0]?.transcript;
		if (typeof transcript === "string") messages.push(transcript);
	});
	socket.addEventListener("close", (event) => resolveClosed((event as unknown as { code: number }).code));
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve());
		socket.addEventListener("error", () => reject(new Error("websocket error before open")));
	});
	return {
		messages,
		closeCode,
		send(frame) {
			socket.send(frame);
		},
	};
}

/** 100 ms of silence as linear16 — the chunk size the bridge feeds on. */
function silence(): Uint8Array {
	return new Uint8Array(1_600 * 2);
}

/**
 * Open a raw WebSocket by hand, send one audio frame, then vanish with FIN
 * instead of a close frame — what a crashed renderer or a window teardown does.
 */
async function rawAbandon(port: number): Promise<void> {
	const socket = connectRaw(port);
	await new Promise<void>((resolve, reject) => {
		socket.on("error", reject);
		socket.write(
			`GET /listen?language=en HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
				"Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
		);
		socket.once("data", (chunk: Buffer) => {
			if (!chunk.toString("latin1").includes("101 Switching Protocols")) {
				reject(new Error(`handshake refused: ${chunk.toString("latin1")}`));
				return;
			}
			resolve();
		});
	});
	const payload = Buffer.alloc(1_600 * 2);
	const mask = Buffer.from([1, 2, 3, 4]);
	const masked = Buffer.from(payload);
	for (let i = 0; i < masked.length; i++) masked[i] = (payload[i] as number) ^ (mask[i % 4] as number);
	const header = Buffer.alloc(8);
	header[0] = 0x82;
	header[1] = 0x80 | 126;
	header.writeUInt16BE(payload.length, 2);
	mask.copy(header, 4);
	socket.write(Buffer.concat([header, masked]));
	socket.end(); // FIN, no close frame
	await new Promise((resolve) => setTimeout(resolve, 300));
}

function connectRaw(port: number): import("node:net").Socket {
	return createConnection({ host: "127.0.0.1", port });
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
}

const running: Array<() => void> = [];
after(() => {
	for (const stop of running.splice(0)) stop();
});

async function bridgeWithModels(planEnv?: Record<string, string>): Promise<{ bridge: Bridge; port: number }> {
	const dir = modelDir();
	const port = await freePort();
	const bridge = startBridge({ modelsDir: dir, port, planEnv });
	running.push(() => {
		bridge.stop();
		rmSync(dir, { recursive: true, force: true });
	});
	const ready = await bridge.waitFor("ready");
	assert.equal(ready.port, port);
	return { bridge, port };
}

describe("dictation bridge protocol", () => {
	it("announces the chosen model, then frames committed deltas on word boundaries", async () => {
		const { bridge, port } = await bridgeWithModels();
		const ready = bridge.events.find((event) => event.type === "ready");
		assert.equal(ready?.backend, "CPU");
		assert.equal((ready?.model as { arch?: string })?.arch, "parakeet");

		const client = await connect(port);
		for (let index = 0; index < 3; index++) client.send(silence());
		// The stub ends its second hypothesis mid-word ("…fo"), which must be held.
		await until(() => client.messages.length >= 2);
		assert.deepEqual(client.messages, ["The quick brown", "fox"]);

		client.send(JSON.stringify({ type: "CloseStream" }));
		assert.equal(await client.closeCode, 1000);
		// finalize() completes the hypothesis; the held token arrives last.
		assert.deepEqual(client.messages, ["The quick brown", "fox", "jumps"]);
		for (const message of client.messages) assert.equal(message, message.trim(), message);
		assert.equal(client.messages.join(" "), "The quick brown fox jumps");
	});

	it("serves one dictation at a time and leaves the active one intact", async () => {
		const { port } = await bridgeWithModels();
		const first = await connect(port);
		first.send(silence());

		const second = new WebSocket(`ws://127.0.0.1:${port}/listen?language=en`);
		const rejected = await new Promise<boolean>((resolve) => {
			second.addEventListener("open", () => resolve(false));
			second.addEventListener("close", () => resolve(true));
			second.addEventListener("error", () => resolve(true));
		});
		assert.equal(rejected, true);

		first.send(JSON.stringify({ type: "CloseStream" }));
		assert.equal(await first.closeCode, 1000);
		assert.ok(first.messages.length > 0);
	});

	it("maps the app's language code onto a model locale", async () => {
		const { bridge, port } = await bridgeWithModels();
		await connect(port, "it");
		const started = await bridge.waitFor("session");
		assert.equal(started.language, "it-IT");
	});

	it("refuses a language the model does not speak instead of substituting one", async () => {
		const { bridge, port } = await bridgeWithModels();
		// The stub advertises en-US and it-IT only.
		const client = await connect(port, "ar-EG");
		assert.equal(await client.closeCode, 4400);
		const refused = await bridge.waitFor("language-refused");
		assert.equal(refused.requested, "ar-EG");
		assert.match(String(refused.reason), /does not speak ar-EG/);
		assert.deepEqual(client.messages, []);

		// A refused language must not take the session slot.
		const client2 = await connect(port, "it");
		client2.send(JSON.stringify({ type: "CloseStream" }));
		assert.equal(await client2.closeCode, 1000);
	});

	it("keeps the partial transcript when a native call fails mid-session", async () => {
		// Owner decision: a native fault ends like a normal end (close 1000, text
		// flushed) and the failure rides the event stream instead of eating words.
		const { bridge, port } = await bridgeWithModels({ LH_STT_STUB_FAIL_AT: "3" });
		const client = await connect(port);
		for (let index = 0; index < 3; index++) client.send(silence());
		assert.equal(await client.closeCode, 1000);
		assert.deepEqual(client.messages, ["The quick brown", "fox"]);
		const error = bridge.events.find((event) => event.type === "error");
		assert.match(String(error?.reason), /simulated native feed failure/);
	});

	it("reclaims the slot when the peer vanishes without a close frame", async () => {
		// Regression: an upgrade socket that sees FIN fires "end" and never
		// "close", so ignoring "end" wedged dictation until a restart.
		const { bridge, port } = await bridgeWithModels();
		await rawAbandon(port);

		const client = await connect(port);
		client.send(JSON.stringify({ type: "CloseStream" }));
		assert.equal(await client.closeCode, 1000);
		const starts = bridge.events.filter((event) => event.type === "session" && event.phase === "start");
		assert.equal(starts.length, 2);
	});

	it("exits 2 with the models directory named when nothing can stream", async () => {
		const dir = modelDir({});
		const bridge = startBridge({ modelsDir: dir, port: await freePort() });
		running.push(() => {
			bridge.stop();
			rmSync(dir, { recursive: true, force: true });
		});
		const error = await bridge.waitFor("error");
		assert.equal(error.fatal, true);
		assert.match(String(error.reason), /no \.gguf files found/);
		assert.equal(await bridge.exit, 2);
	});
});

/** 100 ms of audible audio as linear16 — loud enough to pass the silence guard. */
function tone(): Uint8Array {
	const frame = Buffer.alloc(1_600 * 2);
	for (let index = 0; index < 1_600; index++) frame.writeInt16LE(index % 2 === 0 ? 1_000 : -1_000, index * 2);
	return new Uint8Array(frame);
}

async function bridgeWithOfflineModel(planEnv?: Record<string, string>): Promise<{ bridge: Bridge; port: number }> {
	const dir = modelDir({ "canary-stub-offline.gguf": "stub" });
	const port = await freePort();
	const bridge = startBridge({ modelsDir: dir, port, planEnv });
	running.push(() => {
		bridge.stop();
		rmSync(dir, { recursive: true, force: true });
	});
	const ready = await bridge.waitFor("ready");
	assert.equal((ready.model as { streaming?: boolean })?.streaming, false);
	return { bridge, port };
}

describe("dictation bridge offline models", () => {
	it("decodes windows while recording, then the tail on CloseStream", async () => {
		const { port } = await bridgeWithOfflineModel();
		const client = await connect(port, "it");
		for (let index = 0; index < 25; index++) client.send(tone());
		await until(() => client.messages.length >= 1);
		assert.equal(client.messages.length, 1, "one window is decoded while the user is still speaking");
		const first = /^window1-(\d+)-it-IT$/.exec(client.messages[0]!);
		assert.ok(first, client.messages[0]);
		const firstSamples = Number(first[1]);
		// The stub's session admits a 2 s clip; the window must stay under it.
		assert.ok(firstSamples <= 32_000, `window stays within the model limit, got ${firstSamples}`);

		client.send(JSON.stringify({ type: "CloseStream" }));
		assert.equal(await client.closeCode, 1000);
		assert.equal(client.messages.length, 2, "the buffered tail is decoded before the close");
		const second = /^window2-(\d+)-it-IT$/.exec(client.messages[1]!);
		assert.ok(second, client.messages[1]);
		assert.equal(firstSamples + Number(second[1]), 40_000, "windows cover the audio exactly once");
	});

	it("never decodes silence", async () => {
		const { port } = await bridgeWithOfflineModel();
		const client = await connect(port);
		for (let index = 0; index < 25; index++) client.send(silence());
		client.send(JSON.stringify({ type: "CloseStream" }));
		assert.equal(await client.closeCode, 1000);
		assert.deepEqual(client.messages, []);
	});

	it("asks a model that advertises no languages for its own default", async () => {
		// Probed against parakeet-tdt-0.6b-v3: run() rejects a seeded locale the
		// model never advertised, so the bridge must not send one.
		const dir = modelDir({ "parakeet-stub-offline-nolang.gguf": "stub" });
		const port = await freePort();
		const bridge = startBridge({ modelsDir: dir, port });
		running.push(() => {
			bridge.stop();
			rmSync(dir, { recursive: true, force: true });
		});
		const ready = await bridge.waitFor("ready");
		assert.deepEqual((ready.model as { streaming?: boolean })?.streaming, false);

		const client = await connect(port, "it");
		for (let index = 0; index < 21; index++) client.send(tone());
		await until(() => client.messages.length >= 1);
		assert.match(client.messages[0]!, /^window1-\d+-none$/, "no language is seeded into a model that lists none");
		client.send(JSON.stringify({ type: "CloseStream" }));
		assert.equal(await client.closeCode, 1000);
	});

	it("keeps the session contract when a decode faults", async () => {
		const { bridge, port } = await bridgeWithOfflineModel({ LH_STT_STUB_OFFLINE_FAIL_AT: "1" });
		const client = await connect(port);
		for (let index = 0; index < 21; index++) client.send(tone());
		const error = await bridge.waitFor("error");
		assert.equal(error.fatal, false);
		assert.match(String(error.reason), /simulated offline decode failure/);
		assert.equal(await client.closeCode, 1000, "a fault closes like a normal end so the user keeps their words");
	});
});
