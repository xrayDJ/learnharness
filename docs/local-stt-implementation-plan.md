# Implementation plan: frictionless install + swappable local STT runtime

Status: **phases A–E2 implemented and on `main` (2026-12-01).** The fork's app is
built and installed by `scripts/local.sh setup` and runs dictation on this machine
(Linux x64, Vulkan). Still open: phase F's check that a spoken sentence lands in the
composer of the installed app, macOS and the AppImage path (untested), and decision
7 (`OPEN`). Decisions taken with the owner on 2026-12-01 are recorded below.
Design authority stays with `docs/local-dictation-implementation-plan.md`
(opt-in downloads, loopback-only, supervised worker, 0.5.2 pin). The facts still
worth keeping from the retired handoff doc are under "Kept from the handoff" below.

## Decisions

| # | Decision | Choice |
|---|---|---|
| 1 | Who hosts the bridge | **Server-spawned child** from `instrumentation.ts`; the child serves `ws://127.0.0.1:8765` itself. Renderer untouched. |
| 2 | Port | **Fixed 8765.** No `LH_STT_PORT`, no config endpoint, no renderer change. |
| 3 | Model discovery | **Scan a models directory**, streaming-ASR models only, `LH_STT_MODEL` overrides. No Settings UI. |
| 4 | Custom runtime slot | **Env vars only**: `LH_STT_RUNTIME_DIR`, `LH_STT_BACKEND`. No Settings UI. |
| 5 | Provider install | **Part of `scripts/local.sh setup`**, platform auto-detected, offering the matching provider; the install is a **guided, interactive** flow that confirms the detection with the user before downloading. |
| 6 | Script shape | **One `scripts/local.sh` with subcommands**: `setup` (guided), `run`, `stop`. |
| 7 | 0.4.0 selectable | **No.** The 0.5.2 binding verifies the native ABI itself (`verifyLayouts`) and its provider contract pins header hash `d550d6960224e260`; the local 0.4.0 install records `98540564cd329b85`. 0.5.2 is the only runtime unless a HIP/ROCm build is made against 0.5.2. `OPEN`: confirm with one `TRANSCRIBE_LIBRARY=/usr/lib/transcribe-cpp/libtranscribe.so` load attempt, which needs your OK to read that directory. |
| 8 | No-TTY setup | **Not handled** this iteration; `setup` assumes an interactive terminal. |
| 9 | Language the model cannot speak | **Refuse, never substitute** (owner, 2026-12-01). The bridge checks the request against the model's advertised `capabilities.languages`; an unsupported code takes no session slot, emits `language-refused` with the reason, and closes **4400**. The picker keeps offering all 105 codes (a renderer change is out of scope), so the sentence lives in the status route and the logs. Bare codes the app's own table cannot map (`af`) are refused the same way; `et` gained its missing `et-EE` mapping. **Refined 2026-12-10:** a model that advertises base ISO 639 codes only (canary-1b-v2 lists `it`, `de`, …) is asked for its base code instead of being refused — still the same language, never a different one. Without that, every language was refused on such a model. |
| 10 | Native fault mid-session | **Close 1000 with the text, report the fault separately** (owner, 2026-12-01). The held token is flushed, the renderer finalizes and keeps the partial transcript, and a `{type:"error", fatal:false}` event carries the reason to the status route. |
| 11 | How `run` learns what `setup` confirmed | **A gitignored `.local.env` at the repo root** (owner, 2026-12-01), written by `setup` and read by `run`: per-checkout, never shipped, since every machine configures it at setup. Paths and backend choices only, never keys. Not named `.env*`, which Next.js would auto-load. |
| 12 | `setup` model step | **Scan, then offer a path** (owner, 2026-12-01). List the streaming models found in `<dirname(LH_DATA_DIR)>/models`; if there are none, or the user declines them, accept a typed path to a GGUF, validate it as streaming ASR, and save it as `LH_STT_MODEL` in `.local.env`. Nothing is downloaded or copied. Validation needs the native runtime, so with the provider skipped the step **refuses to save any model** and says why. |
| 13 | `run` lifecycle | **Foreground; the window owns it** (owner, 2026-12-01), like the old `learnharness-local` launcher: `run` blocks while the window is open, and closing it or Ctrl-C stops the server and its dictation child. `stop` cleans up a run that was killed or left behind. |
| 14 | App port for `run` | **Fixed 3100** (owner, 2026-12-01), as in the old launcher; `run` refuses with a clear message when 3100 is taken. No override variable. |
| 15 | Installed app already open | **`run` refuses** (owner, 2026-12-01): "LearnHarness is already running; quit it first", so two servers never write the same data dir. |
| 16 | `run` before `setup` | **Refuse and name `setup`** (owner, 2026-12-01): a missing `.local.env` or `.next/standalone/server.js` is named in the message. `run` never builds and never falls back to defaults. |
| 17 | Platforms | **Linux and macOS** (owner, 2026-12-01); Windows exits with a named reason. macOS uses `@transcribe-cpp/darwin-arm64-metal` or `@transcribe-cpp/darwin-x64-cpu` (CPU only; the 0.5.2 binding ships no Metal build for Intel Macs), `~/Library/Application Support/LearnHarness` and `/Applications/LearnHarness.app/Contents/MacOS/LearnHarness` (electron-builder `productName`). macOS is untested here: there is no Mac to run it on. |
| 18 | Finding the app binary | **Default path, else ask** (owner, 2026-12-01): `setup` checks the platform's standard install path; if it is missing it asks for one and saves it as `LH_BINARY` in `.local.env`. `run` refuses when the saved binary is gone. |
| 19 | `run` output | **Terminal only** (owner, 2026-12-01): the server's output, including `[stt]` lines and the child's errors, streams to the terminal running `run`. Nothing is written to disk. |
| 20 | How `stop` finds its targets | **A PID file written by `run`** (owner, 2026-12-01), gitignored in the repo. `stop` signals only those PIDs (server and window); the server's own shutdown ends the dictation child. Unrelated processes are never touched, and there is no port-based fallback. |
| 21 | Provider step choices | **Install / custom runtime directory / skip** (owner, 2026-12-01), replacing "choose a different tuple": 0.5.2 has exactly one provider per host. The custom choice asks for a directory, checks it carries the platform's library file, and saves it as `LH_STT_RUNTIME_DIR` in `.local.env`. The binding still comes from the prefix (`resolveRuntime`), so it is installed either way. |
| 22 | Where the desktop app comes from | **`setup` builds it from the checkout and installs it** (owner, 2026-12-01): an unsigned electron-builder build, installed system-wide (`.deb` on Linux, a copy in `/Applications` on macOS), so a clone needs no separately downloaded app. This replaces the plan's assumption of a pre-installed `/opt/LearnHarness/learnharness`. Details are to be planned. |
| 23 | Self-update of the installed fork app | **Dropped** (owner, 2026-12-01). The packaged app's built-in updater reads the original author's GitHub Releases and would replace the installed fork with upstream's next release. Pointing it at the fork is impractical: the fork is private, the updater downloads anonymously, and the fork publishes no releases. The fork's app therefore never updates itself. Users pull and rerun `scripts/local.sh setup`; merging upstream stays a deliberate `git merge`. This must be documented for users. |
| 24 | `run` and `stop` once the app is installed | **`run` opens the installed app, exactly as the app menu does; `stop` quits it** (owner, 2026-12-01). They are kept as conveniences only. The installed app starts its own server and dictation, with data under its own `<userData>`. |
| 25 | Making the model visible to the installed app | **Symlink into `<userData>/models`** (owner, 2026-12-01). `setup` links the chosen, validated GGUF into the folder the app scans, and nothing is copied. A moved or deleted original shows as a missing model in `/api/dictation/status`. This replaces `LH_STT_MODEL` in `.local.env` from decision 12. |
| 26 | Custom runtime directory in `setup` | **Dropped for now** (owner, 2026-12-01), replacing decision 21's custom choice. The runtime step is install the npm provider, or skip. A custom build stays possible only by launching the app from a shell with `LH_STT_RUNTIME_DIR` exported, documented as advanced. |
| 27 | `.local.env` and the data/auth step | **Both removed** (owner, 2026-12-01). The installed app always keeps data and auth under its own `<userData>`, and nothing `.local.env` held still reaches it. Retires decisions 11 and 16, and the `LH_DATA_DIR`/`LH_AUTH_FILE`/`LH_BINARY` parts of 12 and 18. `setup` only shows where the app keeps its data. |
| 28 | Non-Debian Linux | **AppImage fallback** (owner, 2026-12-01). On distros without dpkg/apt, `setup` builds the AppImage and installs it in `~/.local/bin` (no sudo), with a `.desktop` entry so it appears in the app menu. Debian-family distros get the `.deb` via sudo, replacing the installed `learnharness` package. Untested here: this machine is Ubuntu-family. |

## Seams found in the code

- **The renderer owns the transport and stays as-is.**
  `src/core/dictation.ts:86` builds `ws://127.0.0.1:8765/listen?language=…`;
  `components/dictation.tsx:423` consumes `{type:"Results", is_final,
  channel:{alternatives:[{transcript}]}}`, sends `{type:"CloseStream"}`,
  live-appends one call per committed delta (`liveAppendsRef`, line 341),
  expects close code 1000 to finalize, tolerates exactly one reconnect, and puts
  a space between appended messages. Audio arrives as linear16 16 kHz mono from
  `public/worklets/pcm-capture.js`.
- **The current bridge holds two rules the renderer depends on**: one dictation
  at a time (a second upgrade is destroyed), and committed deltas split at word
  boundaries because a delta can end mid-word (`stream.text.committed` is
  append-only, so `text-commit.mjs`'s `pending` carry-over must be ported).
- **The server never sees audio**; no dictation route exists. Settings carry
  `DictationSettings { language }` only (`src/core/settings.ts:346`, validated in
  `src/server/settings-body.ts`).
- **`instrumentation.ts`** is the only server start hook — 11 lines, nodejs
  runtime only, already hosting plugin init behind a try/catch that must keep the
  app reachable on failure. The supervisor joins it there.
- **Packaging.** `next.config.ts` uses `output: "standalone"` with
  `serverExternalPackages` + `outputFileTracingIncludes`;
  `scripts/build-server.mjs` already copies `public/` and `.next/static/` and
  refuses to ship `data/`, `auth.json` or `.env*`. A spawned `.mjs` child is not
  traced automatically and must be included explicitly.
- **Pins that must keep passing**: `tests/dictation-language.test.ts` (host
  `127.0.0.1:8765`), `tests/zero-keys.test.tsx` (`DICTATION_NO_BRIDGE` copy).
  Since the port stays fixed and the renderer is untouched, neither changes.

## Objective 1 — guided install (`scripts/local.sh setup`)

Interactive by design. A piped, non-TTY run is not special-cased this iteration:
the script assumes a terminal (decision 8).

Steps, each detecting, explaining, and confirming before acting:

1. **Preflight** — node version, npm, `/opt/LearnHarness/learnharness` (the
   Electron binary the app must run under; plain `node` breaks the headless
   browser helper), writability of the data dir.
2. **Host tuple** — `uname`/`process.platform` → `linux-x64` →
   `@transcribe-cpp/linux-x64-cpu-vulkan`, `darwin-arm64` → `-metal`,
   `win32-x64` → `-cpu-vulkan`, plus `linux-arm64`, `darwin-x64`. Print the
   detected device list (this machine: `Vulkan0` RADV GFX1151 + `CPU`).
3. **Provider** — show the tuple and what it carries, then ask: install it,
   choose a different tuple, or skip (dictation stays off with a named reason).
   Install = `npm install --prefix <runtime prefix> transcribe-cpp@0.5.2`, so the
   provider lands beside the binding and `contract.json` validation still runs.
   Verified by hand on 2026-12-01: 4 packages, 970 ms, and npm selects
   `@transcribe-cpp/linux-x64-cpu-vulkan` on its own. npm's `allowScripts` gate
   warns that `koffi@3.4.0` has an unrun install script — **harmless**: koffi 3.4
   ships its prebuilt FFI binary as the optional dependency
   `@koromix/koffi-linux-x64`, so `npm install --ignore-scripts` is the honest
   form and needs no approval prompt.
4. **Model** — scan the models directory; list streaming-capable models; if none
   exists, print exactly where to drop a GGUF (no download, ever) and continue.
5. **Data/auth paths** — show `LH_DATA_DIR` and `LH_AUTH_FILE`, confirm.
6. **Build** — `npm ci` → `npm run plugins:setup` → `npm run build` →
   `node scripts/build-server.mjs`, with a progress line each.

`run` launches the standalone server under `ELECTRON_RUN_AS_NODE=1
/opt/LearnHarness/learnharness` with `PORT`, `HOSTNAME`, `LH_DATA_DIR`,
`LH_AUTH_FILE`, then the window with `LH_DEV_URL`. `stop` terminates both. The
bridge is *not* started here — the server owns it (decision 1). `docs/getting-started.md`
replaces its manual block with these commands; `npm run dev` keeps working.

### Phase E — concrete plan (approved by the owner, 2026-12-01)

Built from decisions 5, 6, 8 and 11–21. Items marked *proposed* were approved
with the rest of the plan.

**Files**

- `scripts/local.sh`: bash, `set -euo pipefail`, subcommands `setup | run | stop`.
  The repo root is the script's parent directory, never the caller's cwd.
- `scripts/local-stt-check.ts` (*proposed*): a node helper `setup` calls for the
  checks that need the native runtime. `models <dir>` lists ASR models (streaming or not),
  `model <path>` validates one file, `runtime-dir <dir>` checks for the library
  file. It reuses `runtime.ts` and `models.ts` and prints JSON. To keep one probe,
  the closure in `bridge.ts` moves to an exported
  `bindingProbe(binding, backend)` in `models.ts` (*proposed*); `models.ts` stays
  free of native imports because the binding is passed in.
- `.gitignore`: `/.local.env` and `/.local-run.pid` (*proposed* PID file name).
- `docs/getting-started.md`: the Dictation section's manual bridge step becomes
  `scripts/local.sh setup` then `scripts/local.sh run`.

**`.local.env`** (decision 11): `KEY=value` lines, values shell-quoted on write.
It is read by parsing only `LH_DATA_DIR`, `LH_AUTH_FILE`, `LH_STT_MODEL`,
`LH_STT_RUNTIME_DIR` and `LH_BINARY`, never with `source`, so the file cannot run
code. A variable already exported in the shell wins over the file.

**`setup`**: every step explains, then asks before acting. A rerun pre-fills
answers from an existing `.local.env`.

0. Platform: Linux or macOS, else exit with the reason (decision 17).
1. Preflight: node ≥ 24 (type stripping, which the helper needs), npm, the app
   binary at the platform's default path or a typed one saved as `LH_BINARY`
   (decision 18), then the data and auth paths: show the platform defaults
   (`<userData>/data`, `<userData>/auth.json`), confirm or accept others, and check
   the data dir is writable. These come first because the runtime prefix and the
   models folder derive from the data dir (owner, 2026-12-01).
2. Host tuple: print it, the provider package it maps to, and its size.
3. Provider: install with
   `npm install --ignore-scripts --prefix <prefix> transcribe-cpp@0.5.2`, choose a
   custom runtime directory (decision 21), or skip. An existing install is
   reported and kept unless the user asks to reinstall.
4. Model (decision 12): list the streaming models from the scan, or accept a typed
   path. The chosen file is saved as `LH_STT_MODEL` *even when it came from the
   scan* (*proposed*: with several models in the folder, the scan would otherwise
   pick the first by name). With no runtime the step refuses to save a model.
5. Write `.local.env` before building, so a failed build keeps the answers.
6. Build, after confirmation: `npm ci`, `npm run plugins:setup`, `npm run build`,
   `node scripts/build-server.mjs`, with one progress line each.

**`run`** (decisions 13–16, 19)

1. Refuse, naming the fix, when: `.local.env` or `.next/standalone/server.js` is
   missing; the saved `LH_BINARY` is gone; the installed app is running; a live
   PID file exists from an earlier `run` (*proposed*: points at `stop`); or 3100 or
   8765 is already taken (*proposed*: checking 8765 up front, rather than leaving
   it to the child's bind error).
2. Start `ELECTRON_RUN_AS_NODE=1 $LH_BINARY server.js` in `.next/standalone` with
   `PORT=3100 HOSTNAME=127.0.0.1` and the `.local.env` values. Its output goes to
   this terminal.
3. Wait for the server to answer, then print one line from
   `/api/dictation/status` (*proposed*): available plus device, or the error.
4. Open the window: `LH_DEV_URL=http://127.0.0.1:3100 $LH_BINARY`. Write both PIDs
   to `.local-run.pid`.
5. Block on the window. On window exit, Ctrl-C or TERM: SIGTERM the server, wait
   for it (its shutdown ends the 8765 child), then remove the PID file.

**`stop`** (decision 20): read `.local-run.pid`, SIGTERM each PID that is still
alive, wait (*proposed*: up to 10 s, then report what is still running without
escalating to SIGKILL), and remove the file. No file means "nothing to stop".

**Tests** (*proposed*): `tests/local-stt-check.test.ts` runs the helper against
`tests/fixtures/stt-stub-binding.mjs`. `tests/local-sh.test.ts` covers the
non-interactive paths: `.local.env` parsing and precedence, every `run` refusal,
and `stop` with a missing, stale or live PID file (on throwaway processes).
Interactive `setup` is verified by hand, as decision 8 allows.

**Out of scope**: `~/.local/bin/learnharness-local` and `~/learnharness-local-stt/`
live outside the repo. Retiring them was left to the owner, who had them deleted on
2026-12-01, together with the pre-fork copy `~/learnharness-local/`, once the
installed fork app replaced them.

### Phase E2 — build and install the app itself (approved by the owner, 2026-12-01)

Phase E assumed the LearnHarness app was already installed, so a clone needed a
separately downloaded app. Decisions 22–28 replace that: `setup` builds the
fork's own desktop app from the checkout and installs it. The installed app
starts its own server, and dictation with it, so it is used like any app. Items
marked *proposed* were approved with the rest.

**What changes from phase E**

- Removed: `.local.env` and its parsing, the data/auth question, `LH_BINARY`,
  the custom runtime choice, the PID file, and their `.gitignore` lines.
  `scripts/local-stt-check.ts` stays (runtime and model validation), minus
  `runtime-dir`.
- `run` opens the installed app; `stop` quits it (decision 24).
- `electron/main.cjs`: `setupAutoUpdater()` returns at once with a log line
  ("auto-update: disabled in this fork — pull and rerun scripts/local.sh setup")
  and reports `disabled` (decision 23). *Proposed*: a one-line early return, with
  `electron-builder.yml`'s `publish` block left as is, to keep upstream merges
  small.
- *Proposed*: the version stays `0.7.0` (package.json untouched). With no
  updater, the version only shows in the About box.

**`setup`**, explaining and confirming each step as before:

0. Platform: macOS, Debian-family Linux (`dpkg` + `apt`), or other Linux
   (AppImage path, decision 28); anything else exits with the reason.
1. Preflight: node ≥ 24, npm. Refuses while LearnHarness is running (the install
   replaces it), and shows where the app keeps its data (`<userData>`); nothing
   there is touched except `runtimes/` and `models/`.
2. Host tuple, as before.
3. Runtime: install the npm provider into `<userData>/runtimes/transcribe/0.5.2`,
   keep an existing install, or skip (decision 26).
4. Model (decision 25): list streaming models already in `<userData>/models`, or
   take a typed path. Validate it, then symlink it into `models/`. *Proposed*: if
   `models/` holds several streaming models, the app uses the first by name, so
   setup says which one that is, and names an existing link it would replace.
   Without a runtime, no model is linked.
5. Build: `npm ci`, `npm run plugins:setup`, `npm run build`,
   `node scripts/build-server.mjs`, then electron-builder for this host only,
   with `--publish never`:
   - Debian-family: `--linux deb --x64|--arm64`;
   - other Linux: `--linux AppImage --x64|--arm64`;
   - macOS: `--mac dir --arm64|--x64` with signing and notarization off
     (`-c.mac.identity=null -c.mac.notarize=false`), then an ad-hoc signature
     (`codesign --force --deep -s -`) so Apple Silicon will launch it
     (*proposed*).
6. Install, after confirmation:
   - Debian-family: `sudo apt install --reinstall ./dist/LearnHarness-<v>-<arch>.deb`
     (*proposed*: `--reinstall`, so a rebuild with the same version still installs);
   - other Linux: copy the AppImage to `~/.local/bin/LearnHarness.AppImage`, plus
     `~/.local/share/applications/learnharness.desktop` and an icon;
   - macOS: replace `/Applications/LearnHarness.app` with the built bundle.

**`run`**: refuse with "run scripts/local.sh setup" when no installed app is
found; otherwise start it detached, the way the menu does (`/opt/LearnHarness/learnharness`,
the AppImage, or `open -a LearnHarness`), and return.

**`stop`** (*proposed*): quit the app. On Linux that is SIGTERM to the
`learnharness` process; the app's own quit path stops its server and the dictation
child. On macOS it is `osascript -e 'quit app "LearnHarness"'`. Saying "not
running" is fine.

**Docs**: `docs/getting-started.md` replaces the phase E text with: clone, then
`scripts/local.sh setup`, then open LearnHarness. It says plainly that the app
never updates itself, and that new versions come from pulling (or merging
upstream) and rerunning setup.

**Tests**: `tests/local-sh.test.ts` is rewritten for the new refusals and
`run`/`stop` without an app. `tests/local-stt-check.test.ts` loses
`runtime-dir`. A test pins the disabled updater (*proposed*). The build and
install steps are verified by hand on this machine (Ubuntu-family, `.deb`).
macOS and the AppImage path stay untested.

**Risks to know about**: the macOS icon step needs Xcode's `actool`
(`build/icon.icon`), so a Mac without Xcode may fail the build. Each macOS
rebuild may ask for microphone permission again. Installing the `.deb` replaces
the upstream app currently in `/opt/LearnHarness`; your data in
`~/.config/LearnHarness` is untouched.

## Objective 2 — the runtime

### Layout

```
~/.config/LearnHarness/                    (dirname of LH_DATA_DIR)
├── models/*.gguf                          user-supplied, scanned
└── runtimes/transcribe/0.5.2/             the runtime prefix
    └── node_modules/transcribe-cpp/       binding (MIT)
        └── ../@transcribe-cpp/<tuple>/    provider: libtranscribe + ggml backends
```

The child resolves the binding from this prefix, not from the app's
`node_modules`, so no native code and no 64 MB provider ride inside the app
bundle or the repo. `LH_STT_RUNTIME_DIR` points the prefix elsewhere (a custom
HIP build, a tarball unpacked by hand) and `LH_STT_BACKEND` picks
`auto|cpu|vulkan|cuda|rocm|metal`.

### Bridge child (`src/server/stt/bridge.ts`)

Built as `.ts`, not the `.mjs`/JSDoc this section originally proposed: the
packaged Electron node (24.22) and dev node (24.21) both strip types, so the
child shares `runtime.ts`/`models.ts`/`locales.ts` with the server instead of
duplicating their policy. Phase D must therefore trace **five** `.ts` files.

Spawned by the server, listens on 127.0.0.1:8765, speaks WS itself. Ports from
`~/learnharness-local-stt/bridge.mjs`: the handshake/frame code, the locale table
(`en` → `en-US`, `multi` → model default), word-boundary delta splitting, the
`Results` message shape, one-active-session, close 1000 on `CloseStream`. Replaces
the C helper with:

- `TranscribeModel.load(model, { backend })` once at child start — ~160 ms,
  716 MiB, ~28 ms backend init on this machine;
- `session.stream({ commitPolicy: "stable_prefix" })` per connection;
- `stream.feed(float32 chunk)` on arrival (no manual 1.12 s batching — the probe
  committed correctly from 100 ms chunks);
- `stream.text.committed` delta → `Results` with `is_final: true` (finals only;
  `tentative` is never sent — the renderer's deferred/live behavior depends on
  finals arriving once);
- `finalize()` on `CloseStream`, then close 1000;
- stdin/stdout as the only channel to the server (no shared memory, no sockets
  beyond the loopback listen).

Failure contract: model missing, no ASR model, provider absent, backend
unavailable → a named reason on stdout and exit; the server records it and
`GET /api/dictation/status` reports it.

### Supervisor (`src/server/stt/supervisor.ts`, started from `instrumentation.ts`)

Spawn with `ELECTRON_RUN_AS_NODE` (or `process.execPath` when already node),
`stdio: ["pipe","pipe","pipe"]`, `detached: false`. Track: readiness line, last
error, exit code **and signal** (`SIGSEGV`/`SIGABRT` must be nameable), restart
with capped exponential backoff, and stop on app shutdown (`process.on("exit")`,
`SIGINT`/`SIGTERM`). A crash never propagates to the server. If the port is
already bound by a foreign process, report that instead of looping.

### Model selection (`src/server/stt/models.ts`)

Scan `dirname(LH_DATA_DIR)/models/*.gguf` (default `~/.config/LearnHarness/models`),
load each candidate's capabilities cheaply, keep models whose roles include `asr`
and whose `capabilities.supportsStreaming` is true, pick the first
deterministically (sorted), and skip — never fail on — files like
`silero-vad-v6.2-F32.gguf` that raise `UnsupportedRole` (proved by the probe).
`LH_STT_MODEL` wins over the scan.

## Tests

- `tests/stt-runtime-resolution.test.ts` — prefix/runtime/backend precedence,
  every rejection carries a reason; no native library needed.
- `tests/stt-models.test.ts` — directory scan: streaming filter, ordering,
  unsupported-arch skip, `LH_STT_MODEL` override (fixture GGUF headers, no model
  load).
- `tests/stt-delta.test.ts` — word-boundary splitting ported from
  `text-commit.mjs`: mid-word carry-over, empty deltas, final flush.
- `tests/stt-bridge-protocol.test.ts` — drive the child against a stub runtime
  module: `Results` shape, one-active rule, `CloseStream` → 1000, live-append
  ordering.
- `tests/stt-supervisor.test.ts` — spawn a child that exits with a signal,
  assert the recorded signal, the status route body, and one respawn.
- Existing pins unchanged: `dictation-language`, `zero-keys`.
- Real-model runs stay opt-in (need provider + GGUF) and are documented, not
  wired into `npm test`.

## Phases

| Phase | Content | Done when |
|---|---|---|
| A | `stt/runtime.ts` + `stt/models.ts` + their tests | `npm test` green, no native dependency |
| B | `stt/bridge.mjs` (WS + protocol + transcribe) | protocol tests green with a stub runtime |
| C | `stt/supervisor.ts`, `instrumentation.ts` hook, `/api/dictation/status` | crash/spawn/status tests green; app starts with no provider without failing |
| D | Packaging: trace includes, `ELECTRON_RUN_AS_NODE` child spawn | `npm run build` + `scripts/smoke-server.mjs`, bridge reachable from the standalone server |
| E | `scripts/local.sh` (guided `setup`, `run`, `stop`) + `docs/getting-started.md` | fresh clone → two commands → dictation works |
| E2 | `setup` builds and installs the fork's own app; self-update off (decisions 22–28) | clone → `setup` → open LearnHarness → dictation works |
| F | Live end-to-end: provider install, model drop, one spoken sentence | transcript lands in the composer |

A and E are independent of the rest; B depends on A, C on B, D on C, F on all.

## Progress

- **Phase A — done (2026-12-01).** `src/server/stt/runtime.ts` (prefix/`LH_STT_RUNTIME_DIR`/
  `LH_STT_BACKEND` resolution, every rejection naming its cause) and
  `src/server/stt/models.ts` (GGUF scan plus the injected capability probe,
  streaming-ASR filter), with `tests/stt-runtime-resolution.test.ts` and
  `tests/stt-models.test.ts`: 17/17 green, no native library involved.
- **Phase B — done (2026-12-01).** `src/server/stt/bridge.ts` (the child:
  runtime + model resolution, native import, loopback WS, committed-delta
  framing, `CloseStream` → `finalize()` → close 1000, one session at a time,
  JSONL events on stdout, exit 2 for configuration errors), plus
  `src/server/stt/text-commit.ts`, `src/server/stt/locales.ts`,
  `tests/fixtures/stt-stub-binding.mjs` and `tests/stt-bridge.test.ts` /
  `tests/stt-text-commit.test.ts`: 10/10 green against the stub binding, no
  native library needed. The child runs on Node's type stripping (24.x in both
  dev and Electron 44), so it shares `runtime.ts`/`models.ts` with the server
  instead of duplicating policy.
  - Two findings the tests produced: the old bridge answered `Sec-WebSocket-Protocol:
    bearer` unconditionally, which a client that never offered that subprotocol
    rejects — the handshake now echoes only what was asked; and the delta
    splitter flushes everything only when a delta ends on whitespace (a delta
    ending in `.` still holds its last token).
- **Phase C — done (2026-12-01).** `src/server/stt/supervisor.ts` (spawn,
  `LH_STT_PLAN` handover, JSONL reader, exit code **and signal**, capped
  exponential backoff 250 ms → 30 s, no respawn on exit 2/3, shutdown on
  `exit`/`SIGINT`/`SIGTERM`), the boot hook in `instrumentation.ts` (behind
  try/catch, before plugins), `GET /api/dictation/status`
  (`app/api/dictation/status/route.ts`, always 200) and
  `tests/stt-supervisor.test.ts` + `tests/fixtures/stt-fake-bridge.mjs`:
  **11/11 green**. The service is `createSttSupervisor` (explicit deps) plus a
  `globalThis` singleton, because Next compiles the hook and each route as
  separate entries — a module-level singleton would be a different object in the
  route than the one the hook started.
  - The status body is `{available, error, model, backend, device, rejections,
    languageRefused, fault}`. The last two exist because decisions 9 and 10 say
    those sentences surface here: `error` is an availability blocker only, so a
    bridge that refused one language or kept a partial transcript does not read
    as broken.
  - The plan hands over **no port**: the child keeps its own 8765 (decision 2),
    so there is no second place to change it. Pinned by feeding the recorded
    `LH_STT_PLAN` string to the child's real `planFromEnvironment`.
  - A child that dies without printing a reason (node refusing an untraced entry
    file — the phase D failure mode) reports the informative stderr line, e.g.
    `exited with code 1: Error: Cannot find module …`, not a loader frame, and
    is retried like any crash.
  - Verified by booting `next dev` (Turbopack) against a throwaway
    `LH_DATA_DIR` with no runtime installed: the server came up, logged the
    actionable sentence, and `GET /api/dictation/status` answered `200`
    `{available:false, error:"…run scripts/local.sh setup…"}`.
  - Then verified live with the real runtime: provider installed by hand into
    `~/.config/LearnHarness/runtimes/transcribe/0.5.2`, `LH_STT_MODEL` pointed at
    the Nemotron GGUF, and the status body became
    `available:true, backend:"Vulkan0", device:"AMD Radeon Graphics (RADV GFX1151)"`,
    with `http://127.0.0.1:8765/` answering `learnharness local stt bridge`.
  - **Defect that only the dev boot could find**: the child entry defaulted to
    `new URL("./bridge.ts", import.meta.url)`, and Turbopack rewrites the URL of
    modules reached through `instrumentation.ts` to a hashed asset under
    `.next/dev/server/assets/bridge.<hash>.ts` — node refused it
    (`Cannot use import statement outside a module`), and the sibling imports
    would not resolve there anyway. The default is now
    `bridgeEntry()` = `<PATHS.root>/src/server/stt/bridge.ts`, the same seam
    `PATHS.teacherPrompt` uses, pinned by a test that asserts all five child
    files exist beside it. The status route reported the failure correctly
    throughout (code 1 + node's error line), which is how it was diagnosed.
- **Baseline**: `npm test` 5636 tests, 5632 pass, 0 fail, 4 skipped after
  restoring `node_modules` with `npm ci`; `npx tsc --noEmit` clean.
- **After phase C**: `npm test` 5648 tests, 5644 pass, 0 fail, 4 skipped;
  `npx tsc --noEmit` clean, eslint clean.
- **Phase D — done (2026-12-01).** `outputFileTracingIncludes["*"]` gained
  `"src/server/stt/*.ts"` (pinned in `tests/provider-tracing.test.ts`), and
  `scripts/build-server.mjs` refuses a standalone missing any of the five child
  files. Booting the standalone under plain `node server.js` and under
  `ELECTRON_RUN_AS_NODE=1 /opt/LearnHarness/learnharness server.js` gave
  `available:true` on `Vulkan0`, the bridge answering on 8765, and the child entry
  `.next/standalone/src/server/stt/bridge.ts`; `scripts/smoke-server.mjs` passes.
  - **Trace sweep fixed.** Once the supervisor entered the graph, Turbopack traced
    the whole repo (data/, tests/, docs/…) into the instrumentation trace, and
    `build-server.mjs` rightly refused the payload. Turbopack names each culprit in
    the build log ("Dynamic filesystem access causes tracing of the whole
    project"): `runtime.ts` built an `fs.existsSync` path from
    `LH_STT_RUNTIME_DIR`. Two `turbopackIgnore` markers fix it; two older sites
    that swept docs/ and tests/ into 52 route traces since before this work
    (`headless.ts` `spawn`, `pdf-read.ts` download path) got the same marker at
    the owner's request. From a clean build no trace holds data/, tests/ or docs/.
  - `tests/desktop-payload.test.ts`'s fake standalone now carries the five stt
    stubs, which the new packaging guard requires.
  - Known leak, not fixed: `npm test` writes chat/job fixtures into the repo's
    `data/` instead of a temp dir.
- **Phase E — done (2026-12-01).** `scripts/local.sh` (`setup | run | stop`) and
  `scripts/local-stt-check.ts` as planned above. The bridge's model probe moved to
  `bindingProbe` in `models.ts`, so setup and the child accept exactly the same
  models. `.local.env` and `.local-run.pid` are gitignored, and the Dictation
  section of `docs/getting-started.md` now gives the two commands.
  - **Fresh-copy check.** A copy of the tracked and uncommitted files, with a
    throwaway data dir: `setup` installed the provider from npm (4 packages, 2 s),
    accepted the Nemotron path, and built in 58 s. `run` then reported
    `dictation: available on AMD Radeon Graphics (RADV GFX1151)`, with the bridge
    on 8765 from that copy's standalone, and `stop` cleaned up.
  - **Paths exercised by hand.** Setup refused the VAD model with its reason.
    `run` covered normal start, refusing a second run, Ctrl-C (exit 130), and a
    window closed by `stop`. A SIGKILLed `run` left server and window behind, and
    `stop` ended both. `stop` ends the window first: Next's graceful shutdown
    otherwise waits on the window's open connections past the 10 s limit.
  - Tests: `tests/local-stt-check.test.ts` (7) and `tests/local-sh.test.ts` (14).
    The stub binding gained an offline model and a VAD refusal, keyed by file name.
  - Not covered: macOS (no Mac here), and speaking into the composer from the
    `run` window (phase F).
- **Phase E2 — done (2026-12-01).**
  `scripts/local.sh` rewritten per the E2 plan. `setup` now builds the app with
  electron-builder for this host and installs it, `run` opens it, `stop` quits it.
  `.local.env`, the PID file and the custom runtime choice are gone, and the model
  is linked into `<userData>/models`. `electron/main.cjs` returns from
  `setupAutoUpdater()` at once (decision 23): `tests/fork-updater.test.ts` pins
  that, and `tests/automatic-updates.test.ts` is skipped with the reason (owner's
  choice). `docs/getting-started.md` and one README line now document the install
  and the absence of self-updates.
  - Verified here: setup's exact build sequence produced
    `dist/LearnHarness-0.7.0-amd64.deb` (145 MB, package `learnharness` 0.7.0,
    installing to `/opt/LearnHarness`). Its server payload carries all six stt
    files and no `data/`, and its packaged `main.cjs` has the updater off.
    tsc is clean; 104 tests across stt, local, updater, tracing and payload pass.
  - Installed by the owner with `scripts/local.sh setup`: `/opt/LearnHarness` is
    now the fork's build. On launch its log shows `auto-update: disabled in this
    fork` and `[stt] dictation runtime ready on port 8765 (Vulkan0)`, with the
    model found through the link setup made. The bridge runs as a child of the
    installed app, and one en-US dictation session is logged. The packaged server
    answers API calls only from its own window, so `/api/dictation/status` returns
    403 to curl by design; the app's log is the place to look.
  - Seen in that log: four `refused language af` lines before the en-US session,
    which is decision 9 working (the language picker briefly sat on Afrikaans).
  - Still untested: macOS and the AppImage path.
- **Log loop fixed (2026-12-01).** The app's `main.log` had grown to 5.9 GB in two
  minutes (13:28–13:30, before this work started). A broken stdout pipe reports
  asynchronously, as an `error` event on the stream. Unhandled, it became an
  uncaughtException, whose handler logged it to stdout again, forever. `main.cjs`
  now stops writing to stdout after the first failure and keeps every line in
  `main.log`. `tests/fork-epipe-log.test.ts` runs the real `main.cjs` with a stdout
  that fails like a closed pipe: it passes with the fix and hangs in the old loop
  without it. The log was emptied with the owner's OK. The app installed before
  this fix gets it on the next `setup` run.
- **Committed** as `cf3723da` on `main` (2026-12-01), everything except
  `next-env.d.ts`.
- **Phase F — first pass, owner-driven (2026-12-01).** Dictation through
  `next dev` on `Vulkan0` (RADV GFX1151) transcribed **Italian and English**
  correctly and felt fast; the owner confirmed it works. This is the
  loopback-only, live-append path end to end — renderer → fixed 8765 → child →
  transcribe-cpp 0.5.2 → composer. Still **dev only**: phases D (trace the five
  files into the standalone bundle) and E (`scripts/local.sh setup|run|stop`)
  have not landed, so a fresh clone and the packaged app cannot do this yet.

### Independent verification (2026-12-01)

A separate verifier agent reviewed phases A + B against this plan, the renderer
contract (`components/dictation.tsx`), the proven bridge in
`~/learnharness-local-stt/`, and the real `transcribe-cpp@0.5.2` typings — and
ran the child against the real Vulkan provider and the real Nemotron GGUF:
seven finals, close 1000, clean JSONL stdout, ~723 ms. Its findings and their
disposition:

| Finding | Severity | Disposition |
|---|---|---|
| A peer that sent FIN without a close frame left the session active forever, so the one-session gate refused every later dictation until restart | high | **fixed** — `socket.on("end")` settles the session; regression test uses a hand-rolled socket, sends a masked frame, then FIN |
| 32 of the 105 UI codes fail the model (`status 10`), and unsupported codes closed 1011 while bare `et` silently ran as English | high | **fixed per decision 9** — refusal with a named reason and close 4400; `et → et-EE` added; `tests/stt-locales.test.ts` covers all 32 advertised locales |
| A native feed/finalize failure closed 1011 where the old bridge closed 1000 | medium | **fixed per decision 10** — 1000 with the partial transcript plus an error event |
| A bad `LH_STT_BACKEND` discarded the other accumulated rejections | low | **fixed** — rejections are collected, not short-circuited; two new tests |
| `listModels` listed a directory named `*.gguf` as a model | low | **fixed** — `isFile` required; test added |
| `scripts/local.sh` named in the runtime error does not exist yet | low | expected — phase E creates it |
| The child has no packaging story: five `.ts` files, not the one `.mjs` the plan assumed | low | deferred to phase D, which must trace all five and keep the `.ts` specifiers |

Also confirmed by that review, in its own words: strict clients reject a server
that answers with a subprotocol the client never offered (undici, the same family
the browser uses, closes 1006), so echoing only what was asked is required rather
than cosmetic; `TRANSCRIBE_LIBRARY` really does load the 0.5.2 binding and
resolve `Vulkan0` from a custom directory; and type stripping works on both dev
node 24.21 and the packaged Electron's node 24.22.

## Verification

```
npm test && npx tsc --noEmit && npm run build
node scripts/smoke-server.mjs
# bridge alone, real model
LH_STT_RUNTIME_DIR=~/.config/LearnHarness/runtimes/transcribe/0.5.2 \
  LH_STT_MODEL=~/esperimenti/modelli_stt/nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf \
  node src/server/stt/bridge.mjs
# crash isolation: kill -SEGV the child, server stays up, status reports it
```

## Kept from the handoff (retired 2026-12-01)

- **Models are not tied to a binding version.** The 0.5.2 Vulkan provider loads
  every local GGUF. Only `nemotron-3.5-asr-streaming-0.6b` streams; canary-1b-v2
  and the parakeet-tdt models are offline-only, and `silero-vad` is refused with
  `UnsupportedRole`. A load takes ~160 ms on Vulkan (~180–200 ms on CPU).
- The stream snapshot carries **no words, segments or language**, only
  `text.committed` and `text.tentative`, despite the model advertising token
  timestamps.
- No CUDA provider exists on npm, only the ~245 MB release tarballs (sha256 in the
  GitHub API's `digest`). macOS arm64 gets a 2 MB Metal provider.
- transcribe.cpp and its providers are MIT; keep their notices. The fork is
  AGPL-3.0-only.
- Build traps: run `npm run plugins:setup` before `npm run build`; never leave an
  `npm install --no-save` in place (it once upgraded `streamdown` and broke three
  tests), so restore with `npm ci`; only one server may own a data dir at a time.
- Upstream changes come in deliberately: `git fetch upstream && git merge upstream/main`.

## Non-goals for this iteration

CUDA auto-download and digest verification; VAD/turn/speaker roles; changing the
`DEEPGRAM_API_KEY` slot; renderer changes (URL, error copy, live-vs-deferred
behavior); Windows/macOS packaging tests beyond resolution logic; re-converting
or vendoring models; an unattended/CI setup path.
