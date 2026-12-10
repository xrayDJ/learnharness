# Mistral Vibe

LearnHarness can use an externally installed **Mistral Vibe CLI** as a model provider, through its Agent Client Protocol agent (`vibe-acp`). This is separate from the Mistral API key LearnHarness uses for document OCR. The CLI owns authentication, routing, model access, and billing; LearnHarness does **not** guarantee any particular plan or price.

## Set up

1. Install Mistral Vibe and sign in by running `vibe` once in a terminal, on **the machine running the LearnHarness server**, under its OS user. That first run also saves Vibe's model list. No always-running CLI process is needed.
2. Make the executable discoverable in that server's `PATH` or a common location: `~/.local/bin` (the `uv tool` and `pipx` default), `$UV_TOOL_BIN_DIR`, `$XDG_BIN_HOME`, `$PIPX_BIN_DIR`, `/opt/homebrew/bin`, `/usr/local/bin`, or a Nix profile. `vibe-acp` must sit beside `vibe`, as every Vibe install method puts it. On Windows, directly runnable `vibe.exe` and `vibe-acp.exe` are required. Desktop launch environments may differ from terminals.
3. Enable **Settings → Providers → External CLI → Mistral Vibe**. This app-wide opt-in is **off by default**. Turning it on adds one LearnHarness folder to Vibe's trusted folders (see [Workspace trust](#workspace-trust)). Use **Check again** to refresh the installation, trust and model-list status.
4. Select a Mistral Vibe model.

The minimum version is **3.2.2** ([contract](../src/core/contracts/mistral-vibe.ts)), the only version this integration was verified against. The version check runs only `vibe --version`, not authentication or inference. Candidates are checked in discovery order (PATH first), and the first one meeting the minimum is used. Passing proves neither account access, quota, billing method, nor complete protocol compatibility.

## Workspace trust

Vibe reads a project's own prompts and agent profiles only from a folder it trusts, and LearnHarness needs both to put the tutor's prompt in place of Vibe's product prompt. So turning Mistral Vibe on asks Vibe to trust one folder LearnHarness owns, `<LearnHarness data>/mistral-vibe/workspace`, through Vibe's own trust command (the same `trust_cwd` decision Vibe's trust prompt records). That adds one line to `$VIBE_HOME/trusted_folders.toml` (default `~/.vibe`). A trust decision covers every folder below it, so one entry serves every turn.

- Turning Mistral Vibe off removes exactly that line; every other entry stays byte for byte. LearnHarness edits the file itself because Vibe's ACP agent has no command to forget a decision; the edit does not take Vibe's file lock.
- **Check again** restores the entry if it was removed outside LearnHarness. Settings shows whether the workspace is trusted, and Mistral Vibe models are unavailable while it is not: an untrusted run would silently use Vibe's own prompt.
- Trust lets Vibe load that folder's `.vibe/` files (config, hooks, prompts, agents, skills, plugins) when it runs there. LearnHarness writes only a prompt and an agent profile per turn. Anything else that can write into your LearnHarness data folder could add files there too, the same trade-off as any folder you trust in Vibe. Your own Vibe use elsewhere is unaffected.
- Vibe's ACP agent refuses a trust that lasts one session (`trust_session`), so a saved entry is the only route in 3.2.2.

## Models

LearnHarness offers **only Mistral-hosted models**, read from the list Vibe itself downloads from Mistral (`GET <api_base>/model-catalog?surface=vibe-code`) and caches in `$VIBE_HOME/model_catalog_cache.json`. LearnHarness reads that file read-only and never fetches it itself, so it never touches Vibe's credentials.

- Models you add yourself in `config.toml` (for example OpenRouter routes) are never offered.
- Vibe hides some catalog entries for your plan or its experiments, so LearnHarness also asks Vibe which models it will run: it opens an ACP session in an empty folder, without a model call, and reads the session's `model` option. Only cached Mistral-hosted models on that list are offered. The check runs in the background once Vibe is enabled, again whenever the cache file changes, and on **Check again**; until it has succeeded, the whole cached list is offered so saved model choices keep resolving.
- The freshest cache entry within Vibe's 30-day lifetime is used. If the file is missing, expired, or unreadable, no models are offered; run `vibe` once to refresh it.
- Image support, thinking levels, and the context window come from each catalog entry. A model without vision is text-only in LearnHarness, so image submissions are refused as for any text-only model.

## What goes through the CLI

LearnHarness keeps control of its agent loop, tools, questions, saved history, and jobs. Each learner turn starts `vibe-acp` without a shell in a fresh folder inside the trusted workspace (`workspace/turns/turn-…`). That folder holds the tutor's prompt (`.vibe/prompts/learnharness.md`) and a `learnharness` agent profile (`.vibe/agents/learnharness.toml`) that names it and refuses every Vibe built-in. LearnHarness then opens a session (`initialize`, `session/new`), sets the model, thinking level and the `ask` approval mode with `session/set_config_option`, and sends the prompt with `session/prompt`. **Vibe's core guidance still comes before the tutor's prompt**, which Vibe does not let a caller remove. The folder is removed when the run ends.

The launcher removes credentials injected **only by LearnHarness's key store**. Vibe's own sign-in (system keyring or its `.env`) remains available and decides billing. LearnHarness also sets, through Vibe's `VIBE_*` environment layer (which outranks your `config.toml` and the workspace's files, though not an enforced admin config):

- `VIBE_MCP_SERVERS`: one token-protected loopback MCP bridge exposing the turn's LearnHarness tools.
- `VIBE_TOOLS`: every LearnHarness tool `always`; every Vibe built-in (`bash`, `read_file`, `write_file`, `edit`, `grep`, `web_fetch`, `task`, `run_typescript`, and the rest) `never`.
- `VIBE_DEFAULT_AGENT=learnharness`, the turn's own agent profile.
- `VIBE_BYPASS_TOOL_PERMISSIONS=false`; `VIBE_OUTSIDE_WORKDIR=deny`.
- Background processes, subagents, Mistral connectors, session logging, update checks, and auto-update off.
- `VIBE_INCLUDE_PROJECT_CONTEXT=false`, which also keeps `$VIBE_HOME/AGENTS.md` out of the tutor's prompt.

Built-ins are refused three times over: `never` in `VIBE_TOOLS`, `never` again in the agent profile, and LearnHarness answers every ACP permission request Vibe sends with a rejection. **They still stay visible to the model.** In 3.2.2 Vibe's file system tools are wired into its core and cannot be hidden. A model may occasionally try one, get a refusal, and spend a step on it. Your own `config.toml` MCP servers still start, but their tools are refused like the built-ins.

Vibe offers MCP tools, LearnHarness's included, only through tool search: the model finds them with `search_tool_functions` and calls them from a small `run_typescript` program. Vibe cancels any call made from a program after a **fixed 60-second budget** that no setting changes. LearnHarness's question tools answer at once (the learner's answer arrives in a later request), so this only affects a tool whose own work takes over a minute, such as a slow `web_fetch_pdf` download in a research job that runs on a Mistral Vibe model. Vibe then tells the model the call timed out, and the model may retry it.

Vibe sends no call identity with MCP requests. A call is admitted only with the bridge's bearer token, a tool declared for this response, and arguments that pass the tool's schema; a call with invalid arguments goes back to the model as a tool error and is never run.

These are integration boundaries, **not an OS sandbox or a provider-policy certification**, and they depend on the CLI honoring them. Bounded CLI stderr is logged when a run fails, so server logs can contain CLI diagnostics.

## Images

Images in the **newest learner message** go to the model inline, as ACP image blocks. Older images in the replayed history become markers such as `[image 1 — call view_image with id 1 to see it]`, and the bridge offers an adapter-internal `view_image` tool that returns them, so a long chat does not resend every image each turn. These lookups never reach LearnHarness's agent loop or saved history. Tool results that contain images reach the model directly.

## Streaming, questions, reuse, and cancellation

Text and reasoning **stream as Vibe produces them** (`agent_message_chunk` and `agent_thought_chunk`); each Vibe message becomes its own block.

A tool call ends the current response and holds Vibe's MCP request until LearnHarness returns the result. If several calls arrive together, they are handed over one at a time. A held session continues only for the same owner, session, prompt, tools, model, and thinking level; it expires after **10 minutes** idle. Otherwise the next call starts a fresh session and replays active history as labelled text, as for [Claude Code](claude-code.md). The persisted LearnHarness transcript is authoritative; Vibe's session logging is off and nothing is resumed.

Abort sends `session/cancel` and terminates the agent. Normal end, failure, abort, and idle expiry close the bridge and remove the turn folder. Cleanup is not guaranteed after an OS crash or forced server termination.

## Usage and troubleshooting

Token usage comes from the `session/prompt` result at the end of each Vibe run, so it covers the whole run and appears on its last response. Dollar costs remain **unpriced** and menus say **CLI billing**.

| Symptom | Check |
| --- | --- |
| No Mistral Vibe models | Enable the opt-in; check discovery; run `vibe` once so its model list exists and is under 30 days old; make sure the workspace is trusted. |
| Workspace not trusted | **Check again**. If it stays untrusted, check that `vibe-acp` runs and that `trusted_folders.toml` is writable. |
| A cached model is missing | Vibe does not run it for your account (plan or experiment); **Check again** after your plan changes. |
| Not found, unchecked, or update required | Repair or update Vibe, then **Check again**. Each version probe times out after five seconds. |
| Meets minimum but requests fail | Check Vibe's sign-in, model access, and quota by running `vibe` in a terminal. |
| The model tries `bash` or `read_file` | Expected occasionally: built-ins are visible but refused. |
| A tool call times out after 60 seconds | Vibe's fixed program budget; see [What goes through the CLI](#what-goes-through-the-cli). |
| Answer starts a new session | Expected after idle expiry, restart, or failed reuse validation. |

## Maintainer entry points

[`src/agent/mistral-vibe/`](../src/agent/mistral-vibe/) contains discovery and launch, the ACP connection and service sessions, the workspace and trust file, the catalog reader and accepted-model check, the prompt and image transcript, the MCP bridge, and the stream adapter. The provider is registered in [`models.ts`](../src/agent/models.ts); [`external-cli.ts`](../src/core/external-cli.ts) holds the checks shared with Claude Code (unpriced, CLI billing, no session reuse for one-shot calls). Settings status and trust syncing are in [`server/mistral-vibe.ts`](../src/server/mistral-vibe.ts) and [`server/mistral-vibe-config.ts`](../src/server/mistral-vibe-config.ts).

The `tests/mistral-vibe-*.test.ts` suites use a scripted fake ACP agent ([`fake-vibe-acp.mjs`](../tests/fixtures/mistral-vibe/fake-vibe-acp.mjs)) that calls the real MCP bridge. They cover adapter contracts, not live account eligibility, billing, or lesson quality.
