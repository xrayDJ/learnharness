# Mistral Vibe

LearnHarness can use an externally installed **Mistral Vibe CLI** (`vibe`) as a model provider. This is separate from the Mistral API key LearnHarness uses for document OCR. The CLI owns authentication, routing, model access, and billing; LearnHarness does **not** guarantee any particular plan or price.

## Set up

1. Install Mistral Vibe and sign in by running `vibe` once in a terminal, on **the machine running the LearnHarness server**, under its OS user. That first run also saves Vibe's model list. No always-running CLI process is needed.
2. Make the executable discoverable in that server's `PATH` or a common location: `~/.local/bin` (the `uv tool` and `pipx` default), `$UV_TOOL_BIN_DIR`, `$XDG_BIN_HOME`, `$PIPX_BIN_DIR`, `/opt/homebrew/bin`, `/usr/local/bin`, or a Nix profile. On Windows, a directly runnable `vibe.exe` is required. Desktop launch environments may differ from terminals.
3. Enable **Settings → Providers → External CLI → Mistral Vibe**. This app-wide opt-in is **off by default**. Use **Check again** to refresh the installation and model-list status.
4. Select a Mistral Vibe model.

The minimum version is **3.2.2** ([contract](../src/core/contracts/mistral-vibe.ts)), the only version this integration was verified against. The check runs only `vibe --version`, not authentication or inference. Candidates are checked in discovery order (PATH first), and the first one meeting the minimum is used. Passing proves neither account access, quota, billing method, nor complete protocol compatibility.

## Models

LearnHarness offers **only Mistral-hosted models**, read from the list Vibe itself downloads from Mistral (`GET <api_base>/model-catalog?surface=vibe-code`) and caches in `$VIBE_HOME/model_catalog_cache.json` (default `~/.vibe`). LearnHarness reads that file read-only and never fetches it itself, so it never touches Vibe's credentials.

- Models you add yourself in `config.toml` (for example OpenRouter routes) are never offered.
- Vibe hides some catalog entries for your plan or its experiments, so LearnHarness also asks Vibe which models it will run: it starts `vibe -p x --model <unknown name>`, which Vibe refuses before any model call while listing the names it accepts. Only cached Mistral-hosted models on that list are offered. The check runs in the background once Vibe is enabled, again whenever the cache file changes, and on **Check again**; until it has succeeded, the whole cached list is offered so saved model choices keep resolving.
- The freshest cache entry within Vibe's 30-day lifetime is used. If the file is missing, expired, or unreadable, no models are offered; run `vibe` once to refresh it.
- Image support, thinking levels, and the context window come from each catalog entry. A model without vision is text-only in LearnHarness, so image submissions are refused as for any text-only model.

## What goes through the CLI

LearnHarness keeps control of its agent loop, tools, questions, saved history, and jobs. Each response runs `vibe` in headless mode (`--prompt-file … --output streaming`) without a shell, in an empty temporary working directory. The tutor prompt replaces Vibe's own product prompt through `--system-prompt-file`; **Vibe's core guidance still comes before it**, which the CLI does not let a caller remove.

The launcher removes credentials injected **only by LearnHarness's key store**. Vibe's own sign-in (system keyring or its `.env`) remains available and decides billing. LearnHarness also sets, through Vibe's `VIBE_*` environment layer (which outranks your `config.toml`, though not an enforced admin config):

- `VIBE_MCP_SERVERS`: one token-protected loopback MCP bridge exposing the turn's LearnHarness tools.
- `VIBE_TOOLS`: every LearnHarness tool `always`; every Vibe built-in (`bash`, `read_file`, `write_file`, `edit`, `grep`, `web_fetch`, `task`, `run_typescript`, and the rest) `never`.
- `--approval-policy ask` with no one to ask, so any other call is refused; `VIBE_BYPASS_TOOL_PERMISSIONS=false`; `VIBE_OUTSIDE_WORKDIR=deny`.
- Background processes, subagents, Mistral connectors, session logging, update checks, and auto-update off.
- `VIBE_INCLUDE_PROJECT_CONTEXT=false`, which also keeps `$VIBE_HOME/AGENTS.md` out of the tutor's prompt.

**Vibe's built-in tools stay visible to the model.** In 3.2.2 its file system tools are wired into the CLI's core and `--enabled-tools` cannot hide them; they can only be refused. A model may occasionally try one, get a refusal, and spend a step on it. Your own `config.toml` MCP servers still start, but their tools are refused like the built-ins.

Vibe sends no call identity with MCP requests. A call is admitted only with the bridge's bearer token, a tool declared for this response, and arguments that pass the tool's schema; a call with invalid arguments goes back to the model as a tool error and is never run.

These are integration boundaries, **not an OS sandbox or a provider-policy certification**, and they depend on the CLI honoring them. Bounded CLI stderr is logged when the process closes, so server logs can contain CLI diagnostics.

## Images

Headless Vibe takes text-only prompts. Each image in the conversation becomes a marker such as `[image 1 — call view_image with id 1 to see it]`, and the bridge offers an adapter-internal `view_image` tool that returns the image to the model. These lookups never reach LearnHarness's agent loop or saved history. Within one running process the model keeps an image it has looked at; after a fresh start it must call `view_image` again to see an earlier image. Tool results that contain images reach the model directly.

## Streaming, questions, reuse, and cancellation

Vibe prints whole entries (a reasoning block, a message), not tokens, so text appears **a block at a time**.

A tool call ends the current response and holds Vibe's MCP request until LearnHarness returns the result. If several calls arrive together, they are handed over one at a time. A held process continues only for the same owner, session, prompt, tools, model, and thinking level; it expires after **10 minutes** idle. The bridge's per-call timeout is **30 minutes**. Otherwise the next call starts fresh and replays active history as labelled text, as for [Claude Code](claude-code.md). The persisted LearnHarness transcript is authoritative; Vibe's session logging is off and nothing is resumed.

Abort terminates the child. Normal exit, failure, abort, and idle expiry close the bridge and remove temporary files. Cleanup is not guaranteed after an OS crash or forced server termination.

## Usage and troubleshooting

Token usage comes from the `export.json` Vibe writes when its process exits (`--output-dir`), so a response's usage covers the whole Vibe run and appears on its last response. Dollar costs remain **unpriced** and menus say **CLI billing**; LearnHarness does not import Vibe's own cost figure.

| Symptom | Check |
| --- | --- |
| No Mistral Vibe models | Enable the opt-in; check discovery; run `vibe` once so its model list exists and is under 30 days old. |
| A cached model is missing | Vibe does not run it for your account (plan or experiment); **Check again** after your plan changes. |
| Not found, unchecked, or update required | Repair or update Vibe, then **Check again**. Each version probe times out after five seconds. |
| Meets minimum but requests fail | Check Vibe's sign-in, model access, and quota by running `vibe` in a terminal. |
| The model tries `bash` or `read_file` | Expected occasionally: built-ins are visible but refused. |
| Answer starts a new process | Expected after idle expiry, restart, or failed reuse validation. |

## Maintainer entry points

[`src/agent/mistral-vibe/`](../src/agent/mistral-vibe/) contains discovery and launch, the catalog reader and accepted-model check, the prompt and image transcript, the MCP bridge, the entry parser, and the stream adapter. The provider is registered in [`models.ts`](../src/agent/models.ts); [`external-cli.ts`](../src/core/external-cli.ts) holds the checks shared with Claude Code (unpriced, CLI billing, no session reuse for one-shot calls). Settings status is exposed by [`server/mistral-vibe.ts`](../src/server/mistral-vibe.ts).

The `tests/mistral-vibe-*.test.ts` suites use a scripted fake CLI ([`fake-vibe.mjs`](../tests/fixtures/mistral-vibe/fake-vibe.mjs)) that calls the real MCP bridge. They cover adapter contracts, not live account eligibility, billing, or lesson quality.
