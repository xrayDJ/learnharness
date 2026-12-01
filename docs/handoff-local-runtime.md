# Handoff: frictionless install + swappable local STT runtime

Written 2026-12-01. Everything below was verified on this machine unless it is
marked as a proposal or an open question. Read `docs/local-dictation-implementation-plan.md`
first for the design decisions; this file adds state, findings and traps.

## What exists

`~/learnharness-fork` is a private GitHub fork of `amosblomqvist/learnharness`
(`github.com/xrayDJ/learnharness`, remote `upstream` = the original), forked from
tag `v0.7.0` (`0292b85b`) so upstream changes merge with `git fetch upstream && git merge upstream/main`.

| Ref | Commit | Contents |
|---|---|---|
| local `main` | `9bcb2c3c` | two merges of `local-dictation`; everything below |
| `origin/main` | `2112f61f` | upstream HEAD, untouched on purpose |
| `origin/local-dictation` | `8e97a06b` | the dictation work |
| `origin/mistral-ocr` | `18885d82` | the OCR work alone |

Commits of interest: `183076e3` Mistral OCR; `18885d82` loopback dictation;
`265323b7` + `ba813295` plan and process-model docs; `09dcf69d` build fix;
`7db7beb8` cloud transport removed; `8e97a06b` tests for live deltas.

## Verified state

- `npm test`: **5562 pass, 0 fail** (exit 0) on `main`'s tree.
- `npx tsc --noEmit`: clean. `npm run build`: exit 0.
- OCR suites 49/49; dictation suites 84/84.
- Live right now: fork build serving `127.0.0.1:3100`, hand-built bridge on `127.0.0.1:8765`.
- `next-env.d.ts` is dirty from the build. Never commit it.

## The two objectives

### 1. Frictionless install of this customized fork

Today a fresh clone needs: `npm ci`, `npm run plugins:setup`, `npm run build`,
then a manual `cp -r .next/static .next/standalone/.next/` and `cp -r public .next/standalone/`,
then launching `server.js` with `ELECTRON_RUN_AS_NODE=1` and the right env.
Proposal (needs the user's sign-off on naming): one script pair, e.g.
`scripts/setup-local.sh` (install + plugins + build + copy) and
`scripts/run-local.sh` (env + launch), documented in `docs/getting-started.md`.
Keep `npm run dev` working for development.

### 2. Swappable runtime, demonstrated end-to-end with the Vulkan provider

Target: dictation loads `transcribe-cpp@0.5.2` in a supervised child process,
using the npm platform provider for the host (Linux x64 → `@transcribe-cpp/linux-x64-cpu-vulkan`,
which carries both CPU and Vulkan), with an override so the user can point at a
custom runtime (their own 0.5.2 HIP/ROCm build, or the existing 0.4.0 install).

Findings from the probe (installed, not yet exercised against a model):
`/tmp/tcprobe` holds `transcribe-cpp@0.5.2`; npm selected
`@transcribe-cpp/linux-x64-cpu-vulkan` automatically (21 MB tarball, 64 MB on disk).
No CUDA provider exists on npm — CUDA is only the 245 MB Linux / 248 MB Windows
release tarballs, verified per asset with the `sha256` `digest` the GitHub API
returns. macOS arm64 gets a 2 MB Metal provider.

Binding API the worker should use: `TranscribeModel.load(path, { backend })`,
`model.createSession()`, `await session.stream({ commitPolicy: "stable_prefix" })`,
`stream.feed(float32chunk)`, `stream.text.{committed, tentative}`,
`await stream.finalize()`, `stream.snapshot`, `stream.reset()`,
`model.supports(feature)`, `model.roles`, `getAvailableBackendsAsync()`,
`backendAvailableAsync(name)`, `initialize()` + `backendState()`.

Runtime layout rule: backend modules must sit next to `libtranscribe`
(`transcribe_init_backends(dir)`), which is what the provider packages already do.

## Decisions not to re-litigate

- No binaries in the repo; every backend is an opt-in download.
- Dictation is loopback-only: no cloud transport, no fallback, no key prompt.
  The `DEEPGRAM_API_KEY` slot stays in auth/settings (transport-only scope).
- Finals append **live**, one call per committed delta; `finish()` settles after
  in-flight appends (`liveAppendsRef` in `components/dictation.tsx`).
- The runtime worker runs in a supervised child process — a native fault must not
  take the server down. Verify a crash yields a nameable signal and a respawn.
- Models are user-supplied; no automatic model download, only capability validation.
- Pin `0.5.2`; recompile/retest anything compiled against 0.4.0 (`stream_helper.c`
  links `libtranscribe.so.0.4`, ABI hash `98540564cd329b85`).
- Fork is AGPL-3.0-only; transcribe.cpp and its providers are MIT (keep notices).

## Open questions for the user

1. Where does the bridge live — spawned by the app server (e.g. `instrumentation.ts`)
   so the renderer keeps talking to `ws://127.0.0.1:8765`, or a separate command
   the launcher starts? The renderer contract is the Results protocol either way.
2. Is the port/URL configurable (env var) or fixed at 8765 in this iteration?
3. Default model directory: `~/.config/LearnHarness/models/*.gguf` is proposed in
   the plan but not implemented.
4. What exactly does "custom runtime slot" mean — an env var pointing at a
   directory plus a backend name, a Settings field, or both?
5. Does the existing 0.4.0 HIP stack stay selectable during the transition, or is
   0.5.2 the only runtime once this lands?

## Traps found the hard way

- `~/learnharness-local` is a **stripped** copy (no `plugins/`, no
  `tests/fixtures/golden-data`, no `.github/`). Never copy files out of it into
  the fork — it also carries local build crutches (`typescript.ignoreBuildErrors`).
- `npm run build` needs `npm run plugins:setup` first, or the core-plugin build
  fails on missing `@codemirror/*`.
- `npm install --no-save <pkg>` upgraded `streamdown` 2.5.0 → 2.8.1 and broke
  three markdown-repair tests. Always restore with `npm ci`; never leave a
  no-save install in place.
- One server owns `~/.config/LearnHarness/data`. Stop the other stack before
  starting a copy, or the graph store is shared between two processes.
- The headless browser helper needs `ELECTRON_RUN_AS_NODE=1 /opt/LearnHarness/learnharness server.js`;
  plain `node server.js` makes every figure fail with "No render engine available".
- `learnharness-local` (`~/.local/bin`) still launches `~/learnharness-local`, i.e.
  the pre-fork build. The fork is currently started by hand.
- Logs: `/tmp/lh-local-stt.log` (bridge), `/tmp/lh-local-app.log` (launcher's server).

## Commands

```bash
cd ~/learnharness-fork
npm ci && npm run plugins:setup && npm run build
cp -r .next/static .next/standalone/.next/ && cp -r public .next/standalone/
# server
cd .next/standalone && PORT=3100 HOSTNAME=127.0.0.1 \
  LH_DATA_DIR="$HOME/.config/LearnHarness/data" LH_AUTH_FILE="$HOME/.config/LearnHarness/auth.json" \
  ELECTRON_RUN_AS_NODE=1 /opt/LearnHarness/learnharness server.js
# window
LH_DEV_URL="http://127.0.0.1:3100" /opt/LearnHarness/learnharness
# single test file
NODE_ENV=test npx tsx --test tests/plugin-dictation.test.tsx
# back to the old stack
~/learnharness-local-stt/start-services.sh --stop && learnharness-local
```

## Suggested first move

Load the existing Nemotron GGUF through the 0.5.2 Vulkan provider in
`/tmp/tcprobe` and stream one second of synthetic silence: this proves 0.5.2
accepts a model converted for 0.4.0 before any repo code depends on it. If it
does not, the fork needs either a re-converted model or a compatibility fallback,
and that decision belongs to the user.
