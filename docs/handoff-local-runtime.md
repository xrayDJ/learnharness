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
| local `main` | `1f29cab6` | two merges of `local-dictation`, then this handoff doc on top of `9bcb2c3c` |
| `origin/main` | `2112f61f` | fork main, untouched on purpose; `upstream/main` has since moved on to `95bb9171` (one commit ahead) |
| `origin/local-dictation` | `8e97a06b` | the dictation work; local `local-dictation` (`9906029b`) adds this doc |
| `origin/mistral-ocr` | `18885d82` | the OCR work alone |

Merging upstream is therefore a deliberate step, not a fast-forward:
`git fetch upstream && git merge upstream/main` on `main` (which is 0 behind
`origin/main` and carries the dictation work on top of the `v0.7.0` fork point).

Commits of interest: `183076e3` Mistral OCR; `18885d82` loopback dictation;
`265323b7` + `ba813295` plan and process-model docs; `09dcf69d` build fix;
`7db7beb8` cloud transport removed; `8e97a06b` tests for live deltas.

## Verified state

- `npm test`: **5562 pass, 0 fail** (exit 0) on `main`'s tree.
- `npx tsc --noEmit`: clean. `npm run build`: exit 0.
- OCR suites 49/49; dictation suites 84/84.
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

Findings from the install probe (see "Probe result" below for the run against
models): `/tmp/tcprobe` holds `transcribe-cpp@0.5.2`; npm selected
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
  the pre-fork build, not the fork.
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

## Probe result (0.5.2 on the Vulkan provider, run 2026-12-01)

The 0.5.2 provider loads and runs every local model. **Models are not coupled to
a binding version:** the GGUFs are plain upstream Hugging Face files, so there is
no "converted for 0.4.0" variant and no re-conversion or compatibility fallback
to decide. What the probe actually confirmed:

| Model | arch | variant | streaming |
|---|---|---|---|
| canary-1b-v2-Q4_K_M | canary | canary-1b-v2 | no |
| nemotron-3.5-asr-streaming-0.6b-Q8_0 | parakeet | nemotron-3.5-asr-streaming-0.6b | yes |
| parakeet-tdt-0.6b-v3-Q8_0 | parakeet | tdt-0.6b-v3 | no |
| parakeet-tdt-1.1b-Q4_K_M, -Q8_0 | parakeet | tdt-1.1b | no |

- Backends: `initialize()` 28 ms → `Vulkan0` (`RADV GFX1151`, `deviceType: igpu`,
  `uma: 1`) plus `CPU`; `backendAvailableAsync` true for `"vulkan"` and `"cpu"`.
- Load: ~160 ms, memory-mapped, 716 MiB of weights resident in Vulkan device
  memory. The CPU backend loads the same file in ~180–200 ms as a fallback.
- Streaming: `session.stream({ commitPolicy: "stable_prefix" })` on the nemotron
  model, 16 kHz f32 fed in 100 ms chunks, transcribed synthesized speech
  correctly apart from one expected substitution ("runs" → "Ryon's") —
  `committed` grew over 5 commits, `finalize()` 34 ms, `state: "finished"`,
  `lastStatus: null`. Feeds return in 0–1 ms because encode runs per completed
  window — over 6.3 s of audio, `melMs` 20 + `encodeMs` 141, with
  `audioCommittedMs` trailing `inputReceivedMs` by at most 930 ms.
- **No words, segments or language on the stream snapshot** (`words: 0`,
  `segments: 0`, `language: ""`) even though the model advertises
  `maxTimestampKind: "token"` and 32 languages. The dictation UI can only build
  on `stream.text.committed` / `.tentative`.
- **`silero-vad-v6.2-F32.gguf` is rejected**: `general.architecture` is
  `silero_vad`, and `TranscribeModel.load` throws `UnsupportedRole` (status 20)
  while reading capabilities. A "scan `models/*.gguf` and validate capability"
  step must tolerate that file rather than fail on it; dictation needs no VAD.

Probe scripts and output live in `/tmp/tcprobe` (`probe.mjs` … `probe4.mjs`,
`out.json`); the repo was not involved. The `0.4.0` pinning decision above still
stands for *code* — `stream_helper.c` links `libtranscribe.so.0.4` (header hash
`98540564cd329b85`, versus 0.5.2's `d550d6960224e260`) — but it does not apply to
model files.
