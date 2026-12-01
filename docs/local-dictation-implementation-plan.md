# Local dictation: opt-in runtime downloads

**Status: plan only, awaiting approval.** No code, no dependencies and no
settings changes are made by this document. The current fork carries the
machine-specific dictation patch described under "Today"; nothing below has
been implemented.

## Today

Upstream LearnHarness dictates through Deepgram. This fork instead points the
client at a loopback WebSocket (`ws://127.0.0.1:8765`) served by
`bridge.mjs`, which drives a C worker (`stream_helper.c`) linked against a
locally built `transcribe-cpp-rocm-gfx1151 0.4.0` installed in
`/usr/lib/transcribe-cpp` and a 717 MB Nemotron GGUF under
`~/esperimenti/modelli_stt/`. None of that is in the repository, so a fresh
clone has a dead microphone and reports Deepgram errors that describe the
wrong failure. Two problems: the runtime is not reproducible, and the model
and backend are hardcoded to one machine.

## Decision

Nothing is bundled. Every compute backend is an opt-in download, resolved at
first use rather than at install time:

- **Platform providers (npm).** Upstream publishes `transcribe-cpp@0.5.2`
  (MIT, `koffi` FFI) whose optional dependencies are the per-platform native
  runtimes: `@transcribe-cpp/linux-x64-cpu-vulkan` (21 MB),
  `linux-arm64-cpu-vulkan`, `darwin-arm64-metal` (2 MB), `darwin-x64-cpu`
  (1 MB), `win32-x64-cpu-vulkan` (17 MB). Installing the provider for the
  host platform is the download, with npm supplying integrity and versioning.
- **CUDA (tarball).** No CUDA provider exists on npm; only the release
  tarballs carry it (`transcribe-native-*-linux-x86_64-cuda.tar.gz`, 245 MB;
  Windows 248 MB). Opt-in CUDA therefore means fetching a pinned asset,
  verifying the `sha256` digest the GitHub release API publishes per asset,
  and unpacking it into the runtime directory below. A digest mismatch
  deletes the download and refuses the backend.
- **Runtimes are per-platform directories, not a universal bundle.** Metal
  exists only on macOS arm64, and the CPU tarball already ships Vulkan, so
  a single "all backends" install has no meaning.

Pinned version: **0.5.2** (2026-11-29). The local 0.4.0 install reports ABI
hash `98540564cd329b85`; a downloaded 0.5.2 runtime carries its own
`transcribe.abihash`, so a mixed install is detectable instead of a mystery
crash.

## Storage and selection

- Runtime: `~/.config/LearnHarness/runtimes/transcribe/0.5.2/<provider>/`,
  unpacked so backend modules sit next to `libtranscribe`, which is the
  layout `transcribe_init_backends(dir)` expects.
- Models: `~/.config/LearnHarness/models/*.gguf`, scanned at startup. A model
  is accepted only if its metadata reports the roles the feature needs
  (streaming for dictation); otherwise the message names the missing
  capability instead of loading it and failing mid-sentence.
- Selection at startup: probe for a downloaded provider, preferring CUDA when
  the user enabled it and a working driver is present, otherwise the platform
  provider. No provider, no model, or a disabled setting leaves dictation off
  with a single explanatory line — never a Deepgram error.
- Offline: an already-downloaded provider keeps working; a missing one
  refuses with the download offer rather than retrying silently.

## Open decision

The streaming worker is the one real fork in the road:

1. **Use the npm binding.** `transcribe-cpp` exposes streaming directly
   (`session.stream({ commitPolicy: "stable_prefix" })`, `feed()`,
   `text.committed` / `tentative`, `finalize()`, `snapshot`, `reset`), which
   matches the committed-delta semantics the patched component already
   consumes. This retires `stream_helper.c`, the WebSocket bridge and the
   `LD_LIBRARY_PATH` handling, and gets Linux, macOS and Windows for free.
   Cost: rewrites the local bridge.
2. **Keep the C helper.** Recompile `stream_helper.c` against 0.5.2 headers
   and keep the WebSocket protocol. Preserves the known-good path, but keeps
   a per-platform C build and the hardcoded loopback URL.

Recommendation: option 1. The binding is upstream-supported, MIT, already
ships the provider packages this plan wants, and removes the only compiled
artifact we would otherwise have to build per platform.

## Non-goals

No bundled binaries of any kind, no CUDA-in-installer, no automatic model
download (the user supplies the GGUF; we only validate), no change to the
cloud dictation path upstream ships, and no settings UI beyond what the
existing dictation toggle needs.

## Verification

Focused tests with a fake release/npm endpoint: provider resolution per
platform, digest mismatch rejection and cleanup, offline refusal, model
validation rejecting a non-streaming GGUF, and streaming deltas reaching the
target input in order. Exercise the real 0.5.2 provider on this machine with
the existing Nemotron model, and report the observed result.
