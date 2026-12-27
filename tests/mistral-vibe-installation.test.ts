/** Mistral Vibe discovery, version checks and launch refusal. */
import assert from "node:assert/strict";
import test from "node:test";

import { acpBinaryFor, resolveVibeBinaries } from "../src/agent/mistral-vibe/binary.ts";
import { inspectVibeInstallation, parseVibeVersion, resolveVibeInstallation } from "../src/agent/mistral-vibe/installation.ts";
import { createVibeLauncher, VibeLaunchError, VibeVersionRefusedError } from "../src/agent/mistral-vibe/launch.ts";
import { unsupportedVibeMessage } from "../src/core/contracts/mistral-vibe.ts";

test("parses `vibe X.Y.Z` with an optional ignored build part", () => {
	assert.deepEqual(parseVibeVersion("vibe 3.2.5\n"), [3, 2, 5]);
	assert.deepEqual(parseVibeVersion("3.10.0.7"), [3, 10, 0]);
	assert.equal(parseVibeVersion("vibe dev"), null);
	assert.equal(parseVibeVersion("claude 3.2.2"), null);
});

test("selects the first candidate meeting the minimum, skipping old and unverifiable ones", async () => {
	const versions: Record<string, string> = { "/old/vibe": "vibe 3.1.9", "/bad/vibe": "garbage", "/new/vibe": "vibe 3.2.9", "/newer/vibe": "vibe 3.4.0" };
	const resolution = await resolveVibeInstallation(() => ["/old/vibe", "/bad/vibe", "/broken/vibe", "/new/vibe", "/newer/vibe"], async (binary) => {
		if (!(binary in versions)) throw new Error("spawn failed");
		return versions[binary]!;
	});
	assert.equal(resolution.binary, "/new/vibe");
	assert.deepEqual(resolution.status, { state: "meets-minimum", version: "3.2.9", minimumVersion: "3.2.9" });
});

test("reports update-required for the newest outdated install, unchecked and not-found otherwise", async () => {
	const outdated = await resolveVibeInstallation(() => ["/a", "/b"], async (binary) => binary === "/a" ? "vibe 3.0.1" : "vibe 3.1.0");
	assert.deepEqual(outdated, { binary: "/b", status: { state: "update-required", version: "3.1.0", minimumVersion: "3.2.9" } });
	// The immediately preceding release is outdated because only 3.2.9 was verified.
	const previous = await resolveVibeInstallation(() => ["/a"], async () => "vibe 3.2.8");
	assert.deepEqual(previous, { binary: "/a", status: { state: "update-required", version: "3.2.8", minimumVersion: "3.2.9" } });
	const unchecked = await resolveVibeInstallation(() => ["/a"], async () => { throw new Error("timeout"); });
	assert.equal(unchecked.status.state, "version-unchecked");
	const missing = await resolveVibeInstallation(() => [], async () => "vibe 3.2.9");
	assert.equal(missing.status.state, "not-found");
});

test("status adds the catalog state and model count; an unusable install is never asked", async () => {
	const status = await inspectVibeInstallation({
		refreshModels: async () => ({ catalog: { state: "ready", models: [] }, models: [1, 2] }),
		findBinary: () => ["/v"], readVersion: async () => "vibe 3.2.9",
	});
	assert.deepEqual(status, { state: "meets-minimum", version: "3.2.9", minimumVersion: "3.2.9", catalog: "ready", modelCount: 2 });
	for (const version of ["vibe 3.0.0", "vibe 3.2.3", "vibe 3.2.4", "vibe 3.2.5", "vibe 3.2.8", "vibe 3.3.0"]) {
		const unusable = await inspectVibeInstallation({
			refreshModels: async () => assert.fail("an unusable install is never asked for models"),
			findBinary: () => ["/v"], readVersion: async () => version,
		});
		assert.equal(unusable.modelCount, 0);
	}
});

test("only supported versions run: a newer one is unsupported, preferred over an outdated one, and a supported one wins", async () => {
	const newer = await resolveVibeInstallation(() => ["/a", "/b"], async (binary) => binary === "/a" ? "vibe 3.1.0" : "vibe 3.3.0");
	assert.deepEqual(newer, { binary: "/b", status: { state: "unsupported", version: "3.3.0", minimumVersion: "3.2.9" } });
	const supported = await resolveVibeInstallation(() => ["/a", "/b"], async (binary) => binary === "/a" ? "vibe 3.3.0" : "vibe 3.2.9");
	assert.deepEqual(supported, { binary: "/b", status: { state: "meets-minimum", version: "3.2.9", minimumVersion: "3.2.9" } });
	assert.equal(unsupportedVibeMessage("3.3.0"), "Mistral Vibe 3.3.0 isn't supported (supported: 3.2.9).");
});

test("discovery searches PATH, then uv/pipx/~/.local/bin and system dirs, without duplicates", () => {
	const executables = new Set(["/usr/bin/vibe", "/home/u/.local/bin/vibe", "/opt/uv/bin/vibe"]);
	const found = resolveVibeBinaries({
		env: { PATH: "/usr/bin:/home/u/.local/bin", UV_TOOL_BIN_DIR: "/opt/uv/bin" },
		platform: "linux",
		homeDir: "/home/u",
		cwd: "/",
		isExecutable: (path) => executables.has(path),
	});
	assert.deepEqual(found, ["/usr/bin/vibe", "/home/u/.local/bin/vibe", "/opt/uv/bin/vibe"]);
	const windows = resolveVibeBinaries({
		env: { Path: "C:\\tools" }, platform: "win32", homeDir: "C:\\Users\\u", cwd: "C:\\",
		isExecutable: (path) => path === "C:\\Users\\u\\.local\\bin\\vibe.exe",
	});
	assert.deepEqual(windows, ["C:\\Users\\u\\.local\\bin\\vibe.exe"]);
});

test("the launcher refuses outdated or unverifiable installs, returns null when absent, and starts vibe-acp beside vibe", async () => {
	const spawnProcess = (() => { throw new Error("must not spawn"); }) as never;
	const options = { cwd: "/tmp", env: {} as NodeJS.ProcessEnv };
	assert.equal(await createVibeLauncher({ findBinary: () => [], spawnProcess })(options), null);
	await assert.rejects(async () => createVibeLauncher({ findBinary: () => ["/v"], readVersion: async () => "vibe 3.0.0", spawnProcess })(options),
		(error) => error instanceof VibeLaunchError && /3\.0\.0 requires an update/.test(error.message));
	await assert.rejects(async () => createVibeLauncher({ findBinary: () => ["/v"], readVersion: async () => "??", spawnProcess })(options),
		(error) => error instanceof VibeLaunchError && /could not be checked/.test(error.message));
	await assert.rejects(async () => createVibeLauncher({ findBinary: () => ["/v"], readVersion: async () => "vibe 3.2.4", spawnProcess })(options),
		(error) => error instanceof VibeLaunchError && /3\.2\.4 requires an update/.test(error.message));
	await assert.rejects(async () => createVibeLauncher({ findBinary: () => ["/v"], readVersion: async () => "vibe 3.3.0", spawnProcess })(options),
		(error) => error instanceof VibeVersionRefusedError && error.message === "Mistral Vibe 3.3.0 isn't supported (supported: 3.2.9).");
	await assert.rejects(async () => createVibeLauncher({ findBinary: () => ["/bin/vibe"], readVersion: async () => "vibe 3.2.9", acpExists: () => false, spawnProcess })(options),
		(error) => error instanceof VibeLaunchError && /vibe-acp not found/.test(error.message));
	const spawned: unknown[] = [];
	const fakeSpawn = ((command: string, args: string[], spawnOptions: { cwd: string }) => { spawned.push([command, args, spawnOptions.cwd]); return {}; }) as never;
	await createVibeLauncher({ findBinary: () => ["/bin/vibe"], readVersion: async () => "vibe 3.2.9", acpExists: () => true, spawnProcess: fakeSpawn })(options);
	assert.deepEqual(spawned, [["/bin/vibe-acp", [], "/tmp"]]);
	assert.equal(acpBinaryFor("C:\\tools\\vibe.exe", "win32"), "C:\\tools\\vibe-acp.exe");
});

test("a revoked dispatch stops discovery before the next probe and never spawns vibe-acp", async () => {
	const spawned: unknown[] = [];
	const spawnProcess = (() => { spawned.push("spawned"); return {}; }) as never;
	const options = { cwd: "/tmp", env: {} as NodeJS.ProcessEnv };
	let current = true;
	const assertDispatch = () => { if (!current) throw new DOMException("Registration revoked", "AbortError"); };
	const probed: string[] = [];
	await assert.rejects(
		async () => createVibeLauncher({ findBinary: () => ["/a", "/b"], readVersion: async (binary) => { probed.push(binary); current = false; throw new Error("unverifiable"); }, acpExists: () => true, spawnProcess })({ ...options, assertDispatch }),
		(error) => error instanceof DOMException && error.name === "AbortError");
	assert.deepEqual(probed, ["/a"], "the next candidate is not probed after revocation");
	current = true;
	await assert.rejects(
		async () => createVibeLauncher({ findBinary: () => ["/bin/vibe"], readVersion: async () => { current = false; return "vibe 3.2.9"; }, acpExists: () => true, spawnProcess })({ ...options, assertDispatch }),
		(error) => error instanceof DOMException && error.name === "AbortError");
	assert.deepEqual(spawned, []);
});
