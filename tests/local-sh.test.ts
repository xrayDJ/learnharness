import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The non-interactive parts of `scripts/local.sh` (phases E and E2). The
 * script only runs a subcommand when executed, so each case sources it and
 * then points the app paths and process name at throwaway fakes, so the real
 * installed app and the real data are never touched. Building and installing
 * the app is verified by hand (it needs sudo and minutes of build time).
 */

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(ROOT, "scripts", "local.sh");
const LINUX = process.platform === "linux";

const roots: string[] = [];
const children: ChildProcess[] = [];
after(() => {
	for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = mkdtempSync(path.join(tmpdir(), "lh-local-sh-"));
	roots.push(root);
	return root;
}

/** Async on purpose: a blocked event loop cannot reap the fake processes, and
 *  `kill -0` reports an unreaped zombie as alive. */
function bash(script: string, args: string[] = []): Promise<{ status: number | null; out: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn("bash", ["-c", script, "local-sh-test", ...args], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
		child.stderr.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
		const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
		child.on("error", reject);
		child.on("close", (status) => {
			clearTimeout(timer);
			resolve({ status, out });
		});
	});
}

/** Source the script, then replace platform detection with a fixed fake. */
function sourced(overrides: string, body: string): string {
	return [
		`source ${JSON.stringify(SCRIPT)}`,
		"detect_platform() { OS=linux; ARCH=x64; TUPLE=linux-x64-cpu-vulkan; PACKAGE=deb; USERDATA=/nonexistent; APP_PROCESS=${FAKE_PROCESS:-lh-no-such-app}; }",
		"DEB_BINARY=/nonexistent/learnharness; APPIMAGE=/nonexistent/LearnHarness.AppImage; MAC_APP=/nonexistent/LearnHarness.app",
		overrides,
		body,
	].join("\n");
}

/** A copy of `sleep` under a unique short name: what `pgrep -x` sees. */
function fakeApp(root: string, name: string): string {
	const sleep = ["/bin/sleep", "/usr/bin/sleep"].find((candidate) => existsSync(candidate));
	assert.ok(sleep, "sleep is available");
	const file = path.join(root, name);
	copyFileSync(sleep, file);
	chmodSync(file, 0o755);
	return file;
}

function start(file: string): ChildProcess {
	const child = spawn(file, ["60"], { stdio: "ignore" });
	children.push(child);
	return child;
}

async function gone(child: ChildProcess, ms = 5000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return false;
}

describe("scripts/local.sh", () => {
	it("runs nothing when sourced, and rejects unknown commands", async () => {
		const sourcedOnly = await bash(`source ${JSON.stringify(SCRIPT)}; echo sourced`);
		assert.equal(sourcedOnly.status, 0);
		assert.equal(sourcedOnly.out.trim(), "sourced");
		const unknown = await bash(`bash ${JSON.stringify(SCRIPT)} bogus`);
		assert.equal(unknown.status, 64);
		assert.match(unknown.out, /never updates itself/);
	});

	it("setup refuses without a terminal", async () => {
		const { status, out } = await bash(`bash ${JSON.stringify(SCRIPT)} setup </dev/null`);
		assert.equal(status, 1);
		assert.match(out, /setup is interactive; run it from a terminal/);
	});

	describe("run", () => {
		it("refuses when no app is installed, naming setup", async () => {
			const { status, out } = await bash(sourced("", "cmd_run"));
			assert.equal(status, 1);
			assert.match(out, /LearnHarness is not installed: run scripts\/local\.sh setup first/);
		});

		it("opens the installed .deb app detached and returns", { skip: !LINUX && "Linux launch path" }, async () => {
			const root = scratch();
			const marker = path.join(root, "opened");
			const app = path.join(root, "learnharness");
			writeFileSync(app, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
			chmodSync(app, 0o755);
			const { status, out } = await bash(sourced(`DEB_BINARY=${JSON.stringify(app)}`, "cmd_run"));
			assert.equal(status, 0);
			assert.match(out, new RegExp(`Opened ${app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
			for (let i = 0; i < 50 && !existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 50));
			assert.ok(existsSync(marker), "the app was launched");
		});

		it("falls back to the AppImage when no .deb app is installed", async () => {
			const root = scratch();
			const appimage = path.join(root, "LearnHarness.AppImage");
			writeFileSync(appimage, "#!/bin/sh\n");
			chmodSync(appimage, 0o755);
			const { out } = await bash(sourced(`APPIMAGE=${JSON.stringify(appimage)}`, "detect_platform; installed_app"));
			assert.equal(out, appimage);
		});
	});

	describe("stop", { skip: !LINUX && "process naming is Linux-specific here" }, () => {
		it("says so when the app is not running", async () => {
			const { status, out } = await bash(sourced("", "cmd_stop"));
			assert.equal(status, 0);
			assert.match(out, /LearnHarness is not running/);
		});

		it("quits the app's main process (the oldest of that name) only", async () => {
			const root = scratch();
			const name = `lhfake${process.pid % 100000}`;
			const file = fakeApp(root, name);
			const main = start(file);
			await new Promise((resolve) => setTimeout(resolve, 200));
			const helper = start(file);
			await new Promise((resolve) => setTimeout(resolve, 200));
			const { status, out } = await bash(`FAKE_PROCESS=${name}\n${sourced("", "cmd_stop")}`);
			assert.equal(status, 0);
			assert.match(out, /LearnHarness quit/);
			assert.ok(await gone(main), "the main process got SIGTERM");
			assert.equal(helper.exitCode, null, "later processes of that name are left to the app's own quit path");
			helper.kill("SIGKILL");
		});
	});

	describe("setup's model link", () => {
		const link = (dir: string, file: string) => bash(sourced("", `link_model ${JSON.stringify(file)} ${JSON.stringify(dir)}`));

		it("links a model into models/, creating the folder", async () => {
			const root = scratch();
			const model = path.join(root, "elsewhere", "nemotron.gguf");
			mkdirSync(path.dirname(model));
			writeFileSync(model, "stub");
			const dir = path.join(root, "LearnHarness", "models");
			const { status, out } = await link(dir, model);
			assert.equal(status, 0);
			assert.match(out, /Linked /);
			assert.ok(lstatSync(path.join(dir, "nemotron.gguf")).isSymbolicLink());
			assert.equal(readlinkSync(path.join(dir, "nemotron.gguf")), model);
			assert.match((await link(dir, model)).out, /Already linked/);
		});

		it("replaces a link that points elsewhere, and never a real file", async () => {
			const root = scratch();
			const dir = path.join(root, "models");
			mkdirSync(dir);
			const old = path.join(root, "old", "model.gguf");
			const next = path.join(root, "new", "model.gguf");
			for (const file of [old, next]) {
				mkdirSync(path.dirname(file));
				writeFileSync(file, "stub");
			}
			await link(dir, old);
			const replaced = await link(dir, next);
			assert.equal(replaced.status, 0);
			assert.match(replaced.out, /Replacing the existing link/);
			assert.equal(readlinkSync(path.join(dir, "model.gguf")), next);

			const real = path.join(root, "real");
			mkdirSync(path.join(real, "models"), { recursive: true });
			writeFileSync(path.join(real, "models", "model.gguf"), "a real file");
			const refused = await link(path.join(real, "models"), next);
			assert.equal(refused.status, 1);
			assert.match(refused.out, /already exists and is not a link/);
			assert.equal(lstatSync(path.join(real, "models", "model.gguf")).isSymbolicLink(), false);
		});

		it("leaves a model that is already a real file in models/ alone", async () => {
			// The owner's workflow: put the model the app must use in its own
			// folder, then rerun setup. That must not die or link onto itself.
			const root = scratch();
			const dir = path.join(root, "models");
			mkdirSync(dir, { recursive: true });
			const file = path.join(dir, "canary-1b-v2-Q4_K_M.gguf");
			writeFileSync(file, "stub");
			const { status, out } = await link(dir, file);
			assert.equal(status, 0);
			assert.match(out, /Already in the models folder/);
			assert.equal(lstatSync(file).isSymbolicLink(), false, "no self-referential link");
		});
	});

	it("names the first AMD GPU's target from the kernel's topology, ignoring CPU nodes", async () => {
		const root = scratch();
		const write = (node: string, version: string) => {
			mkdirSync(path.join(root, node), { recursive: true });
			writeFileSync(path.join(root, node, "properties"), `cpu_cores_count 16\ngfx_target_version ${version}\nsimd_count 80\n`);
		};
		write("0", "0");
		write("1", "110501");
		const found = await bash(sourced(`KFD_NODES=${JSON.stringify(root)}`, "amd_gpu_target"));
		assert.equal(found.out.trim(), "gfx1151");
		for (const [version, target] of [["90010", "gfx90a"], ["120001", "gfx1201"], ["90402", "gfx942"]] as const) {
			write("1", version);
			assert.equal((await bash(sourced(`KFD_NODES=${JSON.stringify(root)}`, "amd_gpu_target"))).out.trim(), target);
		}
		const none = await bash(sourced(`KFD_NODES=${JSON.stringify(path.join(root, "missing"))}`, "amd_gpu_target"));
		assert.equal(none.status, 0);
		assert.equal(none.out, "");
	});

	it("setup refuses while the app is running", async () => {
		const { status, out } = await bash(sourced("app_pid() { echo 4242; }", "setup_preflight"));
		assert.equal(status, 1);
		assert.match(out, /LearnHarness is running; quit it first \(setup replaces the installed app\)/);
	});

	it("the Docling step keeps an installed model chosen again, and still fetches for another size or an unusable install", async () => {
		const dir = scratch();
		const runtime = path.join(dir, "runtimes", "docling");
		const models = path.join(dir, "models", "docling");
		const status = (body: Record<string, unknown>) => JSON.stringify({ runtimeDir: runtime, modelsDir: models, ...body });
		// uv counts as present and the installer as done, so a step that goes on
		// reaches its fetch (which fails on the missing venv) and installs nothing.
		const run = (reported: string, choice: string) => bash(sourced([
			`docling_check() { echo '${reported}'; }`,
			`ask() { echo ${choice}; }`,
			"docling_install_runtime() { return 0; }",
		].join("\n"), "setup_docling"));

		const installed = status({ ok: true, kind: "ready", preset: "granite_docling_v2_500m", label: "Granite Docling V2 500M", device: "CPU" });
		const kept = await run(installed, "1");
		assert.equal(kept.status, 0);
		assert.match(kept.out, /Keeping the installed Granite Docling V2 500M: its model files are already in place\./);
		assert.doesNotMatch(kept.out, /Fetching|Downloading/);
		assert.equal(existsSync(runtime), false, "nothing is written when the model is kept");

		const otherSize = await run(installed, "2");
		assert.doesNotMatch(otherSize.out, /Keeping the installed/);
		assert.match(otherSize.out, /Fetching the model's missing or changed files|Docling needs uv to install/);

		const unusable = status({ ok: false, kind: "unusable", reason: "the weights are missing" });
		const repaired = await run(unusable, "1");
		assert.doesNotMatch(repaired.out, /Keeping the installed/);
		assert.match(repaired.out, /Fetching the model's missing or changed files|Docling needs uv to install/);
	});
});
