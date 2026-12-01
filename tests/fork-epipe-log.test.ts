import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";

/**
 * Fork fix (2026-12-01): a broken stdout pipe used to turn every log line into
 * an endless loop. The failed write surfaced later as an 'error' event on
 * stdout, became an uncaughtException, and the handler's log() wrote to stdout
 * again. On 2026-12-01 that produced 5.9 GB of main.log in two minutes. This
 * runs the real electron/main.cjs with fake Electron and a stdout that fails
 * the way a closed pipe does, and asserts the loop is gone.
 */

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const mainSource = readFileSync(mainFile, "utf8");
const mainRequire = createRequire(mainFile);

function shell() {
	const appended: string[] = [];
	let consoleWrites = 0;
	const stdout = new EventEmitter();
	const uncaught: Array<(error: unknown) => void> = [];
	const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
	const app = Object.assign(new EventEmitter(), {
		isPackaged: true,
		name: "LearnHarness",
		setName() {},
		getPath: () => "/fixture/user-data",
		setPath() {},
		requestSingleInstanceLock: () => false,
		quit() {},
		whenReady: () => new Promise(() => {}),
	});
	const electron = {
		app,
		BrowserWindow: class { static getAllWindows() { return []; } },
		Menu: { buildFromTemplate: (value: unknown) => value, setApplicationMenu() {} },
		ipcMain: { on() {}, handle() {} },
		nativeTheme: { shouldUseDarkColors: true, themeSource: "system", on() {} },
		session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
	};
	const context = createContext({
		require: (id: string) => {
			if (id === "electron") return electron;
			if (id === "./dev-server-readiness.cjs") return { waitForDevServer: async () => {} };
			if (id === "node:fs" || id === "fs") return {
				...mainRequire("node:fs"),
				mkdirSync() {},
				appendFileSync: (_file: string, text: string) => { appended.push(text); },
			};
			return mainRequire(id);
		},
		// A closed pipe: the write itself returns, the failure arrives as an
		// 'error' event afterwards (and throws if nobody listens).
		console: {
			log() {
				consoleWrites++;
				queueMicrotask(() => {
					try {
						stdout.emit("error", epipe);
					} catch (error) {
						for (const handler of uncaught) handler(error);
					}
				});
			},
			error() {},
			warn() {},
		},
		process: {
			argv: [],
			env: {},
			platform: "linux",
			versions: {},
			stdout,
			on: (event: string, handler: (error: unknown) => void) => {
				if (event === "uncaughtException") uncaught.push(handler);
			},
		},
		__dirname: path.dirname(mainFile),
		URL,
		AbortController,
		setInterval() {},
		setTimeout() {},
		queueMicrotask,
	});
	runInContext(mainSource, context, { filename: mainFile });
	return {
		log: (line: string) => runInContext(`log(${JSON.stringify(line)})`, context),
		appended,
		writes: () => consoleWrites,
	};
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("fork: a broken stdout cannot loop the log", () => {
	it("stops writing to stdout after the first failure and keeps every line in main.log", async () => {
		const f = shell();
		const before = f.appended.length;
		f.log("first");
		await settle();
		f.log("second");
		f.log("third");
		await settle();
		assert.equal(f.writes(), 1, "only the first line reached the broken stdout");
		const lines = f.appended.slice(before);
		assert.deepEqual(lines.map((line) => line.replace(/^\[[^\]]+\] /, "").trim()), ["first", "second", "third"]);
		assert.equal(lines.some((line) => line.includes("uncaught")), false, "the pipe error never became an uncaught exception");
	});
});
