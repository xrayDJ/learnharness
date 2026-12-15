# Mistral Vibe

LearnHarness can use an externally installed **Mistral Vibe CLI** as a model provider, through its Agent Client Protocol agent (`vibe-acp`) and a small LearnHarness patch that Vibe loads at startup ([below](#the-learnharness-patch)). This is separate from the Mistral API key LearnHarness uses for document OCR. The CLI owns authentication, routing, model access, and billing; LearnHarness does **not** guarantee any particular plan or price.

## Set up

1. Install Mistral Vibe and sign in by running `vibe` once in a terminal, on **the machine running the LearnHarness server**, under its OS user. That first run also saves Vibe's model list. No always-running CLI process is needed.
2. Make the executable discoverable in that server's `PATH` or a common location: `~/.local/bin` (the `uv tool` and `pipx` default), `$UV_TOOL_BIN_DIR`, `$XDG_BIN_HOME`, `$PIPX_BIN_DIR`, `/opt/homebrew/bin`, `/usr/local/bin`, or a Nix profile. `vibe-acp` must sit beside `vibe`, as every Vibe install method puts it. On Windows, directly runnable `vibe.exe` and `vibe-acp.exe` are required. Desktop launch environments may differ from terminals.
3. Enable **Settings → Providers → External CLI → Mistral Vibe**. This app-wide opt-in is **off by default**. Use **Check again** to refresh the installation and model-list status.
4. Select a Mistral Vibe model.

Only **Vibe 3.2.3** is supported ([contract](../src/core/contracts/mistral-vibe.ts)): the patch reaches into Vibe's internals, which may change in any release, so each new Vibe version is verified before LearnHarness accepts it. An older Vibe (3.2.2 included: it has no web search of its own) shows *update required*; a newer one shows *Mistral Vibe 3.3.0 isn't supported (supported: 3.2.3).* Either way its models are unavailable. The version check runs only `vibe --version`, not authentication or inference. Candidates are checked in discovery order (PATH first), and the first supported one is used. Passing proves neither account access, quota, nor billing method.

## The LearnHarness patch

Vibe 3.2.3 offers no supported way to give a client's tools to the model directly or to switch off Vibe's own tools: through ACP the model sees `read_file`, `write_file`, `edit`, `bash`, `skill` and more, and reaches MCP tools (LearnHarness's included) only through tool search and a `run_typescript` program with a fixed 60-second budget. So LearnHarness patches Vibe **in memory, for its own runs only**:

- LearnHarness writes a `sitecustomize.py` to `<LearnHarness data>/mistral-vibe/patch/` (source: [`patch.ts`](../src/agent/mistral-vibe/patch.ts)) and starts your normal `vibe-acp` with that folder on `PYTHONPATH` and `LH_VIBE_TOOLS_ONLY=1`. Python loads the file at startup. **No Vibe file is changed**, and `vibe` in your terminal never loads it.
- Every configuration Vibe hands its native core passes through one class (`HarnessSession`). The patch wraps it and turns off the file system tools, the shell, `wait`, and programmatic tools (tool search, `run_typescript` and their 60-second budget); marks the LearnHarness MCP server's tools as called **directly**; and removes skills. Vibe's other extras (`todo`, `cron`, the scratchpad, `compact_context` and the goal tools) are switched off with Vibe's own `VIBE_DISABLED_TOOLS`. The model sees exactly the LearnHarness tools of the turn, plus Vibe's own web search in a research turn ([below](#web-search)).
- The tutor's prompt replaces Vibe's product prompt through the ACP session's `system_prompt` (read from a private per-turn file). **Vibe's core guidance still comes before it**, which Vibe does not let a caller remove. No trusted folder or agent profile is involved.
- Every turn's prompt stays identical up to its new messages, so Mistral's automatic prompt cache covers the tutor's prompt and the whole chat history (images included) from one turn to the next; in live tests 94–99% of each turn's input was read from the cache. Two things made each turn different before: Vibe lists its built-in plugin in the system prompt with a path inside a throwaway folder that gets a random name per run, which the patch replaces with a fixed name; and Vibe tags its model requests with an `x-affinity` header naming the session (routing to servers that hold its cache), which the patch replaces with a one-way hash of the LearnHarness chat, so all turns of a chat route alike. The chat's ID itself is never sent.
- Model and thinking picks apply to the session only. Without the patch, Vibe's ACP agent saves every pick as your default in `~/.vibe/config.toml`; with it, LearnHarness never writes Vibe's settings.
- **Fail-safe:** if any hook cannot apply (a Vibe internal moved), the patch stops Vibe before it runs and the response fails with *Mistral Vibe could not be prepared for LearnHarness: …* and the reason. Vibe never runs half-patched. Other Python programs that inherit the environment are left alone.

An earlier LearnHarness build asked Vibe to trust a folder for the tutor's prompt; that entry in `~/.vibe/trusted_folders.toml` (`…/mistral-vibe/workspace`) is no longer used and LearnHarness no longer touches the file. Remove the line yourself if you like.

## Models

LearnHarness offers **the models Vibe itself lists**. It learns them from two places.

- **The catalog cache.** Vibe downloads Mistral's model list (`GET <api_base>/model-catalog?surface=vibe-code`) and caches it in `$VIBE_HOME/model_catalog_cache.json` (default `~/.vibe`). LearnHarness reads that file read-only and never fetches it itself, so it never touches Vibe's credentials. The freshest cache entry within Vibe's 30-day lifetime is used. If the file is missing, expired, or unreadable, no models are offered; run `vibe` once to refresh it.
- **The models Vibe runs.** Vibe hides some catalog entries for your plan or its experiments, and it lists models the catalog does not describe, such as ones you added to `config.toml`. So LearnHarness also asks Vibe which models it offers: it opens an ACP session (unpatched) in an empty folder, without a model call, and reads the session's `model` option. Each entry names the model as Vibe selects it, as Vibe shows it, and as Vibe sends it to the provider, and lists the thinking levels Vibe supports for it. The check runs in the background once Vibe is enabled, again whenever the cache file or `config.toml` changes, and on **Check again**; until it has succeeded, the whole cached list is offered so saved model choices keep resolving. A Vibe version that never runs here (outdated or unsupported) lists none.
- **A catalog model** is offered when Vibe lists it. Its image support, thinking levels, and context window come from its catalog entry. A model without vision is text-only in LearnHarness, so image submissions are refused as for any text-only model.
- **A model Vibe lists without a catalog entry** (for example one Mistral's catalog does not list yet, or an OpenRouter route) is offered under the name Vibe shows, with the thinking levels Vibe reports for it. Its context window is the one [Mistral's API documentation](https://docs.mistral.ai/models) states for the model, where LearnHarness knows it (`DOCUMENTED_CONTEXT_WINDOWS` in [`catalog.ts`](../src/agent/mistral-vibe/catalog.ts); GLM-5.4, `zai-glm-5-4`, has 1,048,576 tokens); otherwise the 262,144 tokens Vibe 3.2.3 itself assumes for a model it does not know. Images are passed through: Vibe shows them to the model when the model can see them, and otherwise describes them with a vision model, which costs an extra call on your Vibe account.

## What goes through the CLI

LearnHarness keeps control of its agent loop, tools, questions, saved history, and jobs. Each learner turn starts `vibe-acp` without a shell, working in an empty private folder (`<LearnHarness data>/mistral-vibe/turns/turn-…/work`). LearnHarness opens a session (`initialize`, `session/new`), sets the model, thinking level and the `ask` approval mode with `session/set_config_option`, and sends the prompt with `session/prompt`. The turn folder is removed when the run ends.

The launcher removes credentials injected **only by LearnHarness's key store**, and any inherited `PYTHONPATH` and similar Python variables. Vibe's own sign-in (system keyring or its `.env`) remains available and decides billing. LearnHarness also sets, through Vibe's `VIBE_*` environment layer (which outranks your `config.toml`, though not an enforced admin config):

- `VIBE_MCP_SERVERS`: one token-protected loopback MCP bridge exposing the turn's LearnHarness tools, with a 30-minute per-call timeout.
- `VIBE_TOOLS`: every LearnHarness tool `always`; every Vibe built-in `never`, so one that slipped past the patch would still be refused. A research turn sets Vibe's own `web_search` to `always` instead ([Web search](#web-search)), and Vibe's own `web_fetch` is switched off (`source = "off"`) in every turn. LearnHarness also answers every ACP permission request with a rejection.
- `VIBE_DISABLED_TOOLS`, `VIBE_BYPASS_TOOL_PERMISSIONS=false`, `VIBE_OUTSIDE_WORKDIR=deny`.
- `VIBE_TEST_DISABLE_AUTO_TITLE=1`, Vibe's switch for harnesses: otherwise Vibe makes a second model call each turn to title a session LearnHarness never shows.
- Background processes, subagents, Mistral connectors, session logging, update checks, and auto-update off.
- `VIBE_INCLUDE_PROJECT_CONTEXT=false`, which also keeps `$VIBE_HOME/AGENTS.md` out of the tutor's prompt.

Your own `config.toml` MCP servers still start, but the model calls them only through tool search, which the patch removes, and their tools are refused.

Vibe sends no call identity with MCP requests. A call is admitted only with the bridge's bearer token, a tool declared for this response, and arguments that pass the tool's schema; a call with invalid arguments goes back to the model as a tool error and is never run.

Vibe's usage telemetry to Mistral follows your own Vibe configuration (`enable_telemetry`, on by default); LearnHarness does not override it, because turning it off makes Vibe delete its experiment cache files in `~/.vibe` on every run.

These are integration boundaries, **not an OS sandbox or a provider-policy certification**, and they depend on the CLI honoring them. Bounded CLI stderr is logged when a run fails, so server logs can contain CLI diagnostics.

## Web search

LearnHarness's own `web_search` tool needs a search engine API key (Tavily, Brave, Exa, Firecrawl or Ollama, set in Settings); without one it reports that search is unavailable. Vibe 3.2.3 brings its own web search, which runs under your Vibe sign-in. So when a **research turn** runs through Mistral Vibe, Vibe's `web_search` stands in for LearnHarness's. A research turn is one whose LearnHarness tools include LearnHarness's `web_search`; today that is the researcher sub-agent's turn, when Settings assigns the researcher role a Mistral Vibe model.

In such a turn the model is offered Vibe's `web_search` (allowed explicitly, since LearnHarness answers no permission prompts) and LearnHarness's own `web_search` is left out, so there is one working search tool whether or not a key is set. A search key configured in Settings is then not used in research turns that run through Mistral Vibe; research on any other provider keeps LearnHarness's tool and its key. `web_fetch` does not change: the researcher keeps LearnHarness's keyless `web_fetch`. Vibe 3.2.3 also brings a native `web_fetch`, which it offers whenever its source resolves to `local` (the default without connectors), whatever a `never` permission says; LearnHarness switches it off (`source = "off"`) in every turn, so it is neither offered nor able to clash with a bridged tool of that name.

Vibe runs each search itself, inside the turn, on your Vibe account. LearnHarness's job activity and transcript do not show the individual searches, only the researcher's brief.

## Images

Files added in the chat box reach the model as paths, as for every provider, and the model opens them with LearnHarness's `read` tool; tool results that contain images reach the model directly. Image data already in the conversation (plugin submissions, and images from earlier tool results) is replayed **inline**, as ACP image blocks at its place in the transcript, like the [Claude Code](claude-code.md) adapter, so image-heavy chats resend those images each turn. A text-only model gets `[image omitted: this model can't view images]` instead.

## Streaming, questions, reuse, and cancellation

Text and reasoning **stream as Vibe produces them** (`agent_message_chunk` and `agent_thought_chunk`); each Vibe message becomes its own block.

A tool call ends the current response and holds Vibe's MCP request until LearnHarness returns the result. If several calls arrive together, they are handed over one at a time. A held session continues only for the same owner, session, prompt, tools, model, and thinking level; it expires after **10 minutes** idle. Otherwise the next call starts a fresh session and replays active history as labelled text, as for [Claude Code](claude-code.md). The persisted LearnHarness transcript is authoritative; Vibe's session logging is off and nothing is resumed.

Abort sends `session/cancel` and terminates the agent. Normal end, failure, abort, and idle expiry close the bridge and remove the turn folder. Cleanup is not guaranteed after an OS crash or forced server termination.

## Usage and troubleshooting

Token usage comes from the `session/prompt` result at the end of each Vibe run, so it covers the whole run and appears on its last response. Dollar costs remain **unpriced** and menus say **CLI billing**.

| Symptom | Check |
| --- | --- |
| No Mistral Vibe models | Enable the opt-in; check discovery and the version; run `vibe` once so its model list exists and is under 30 days old. |
| *isn't supported (supported: 3.2.3)* | Your Vibe is newer than LearnHarness has verified. Wait for a LearnHarness update, or install Vibe 3.2.3. |
| Research reports that web search is unavailable | Research uses Vibe's web search only when the researcher's model (Settings) is a Mistral Vibe model. On any other provider, LearnHarness's own `web_search` needs a search engine API key in Settings. |
| *could not be prepared for LearnHarness* | The patch found Vibe's internals changed and stopped it. Report it with the reason shown. |
| A cached model is missing | Vibe does not run it for your account (plan or experiment); **Check again** after your plan changes. |
| A model you added to `config.toml` is missing | It appears once LearnHarness has asked Vibe which models it runs: **Check again**, then reopen the model picker. Vibe must offer it, so check that `vibe` lists it in your terminal. |
| Not found, unchecked, or update required | Repair or update Vibe, then **Check again**. Each version probe times out after five seconds. |
| Meets minimum but requests fail | Check Vibe's sign-in, model access, and quota by running `vibe` in a terminal. |
| Answer starts a new session | Expected after idle expiry, restart, or failed reuse validation. |

## Maintainer entry points

[`src/agent/mistral-vibe/`](../src/agent/mistral-vibe/) contains discovery and launch, the patch, the ACP connection and service sessions, the turn folder, the catalog reader and accepted-model check, the prompt and image transcript, the MCP bridge, and the stream adapter. The provider is registered in [`models.ts`](../src/agent/models.ts); [`external-cli.ts`](../src/core/external-cli.ts) holds the checks shared with Claude Code (unpriced, CLI billing, no session reuse for one-shot calls). Settings status is exposed by [`server/mistral-vibe.ts`](../src/server/mistral-vibe.ts).

To support a new Vibe version: check that `HarnessSession.create/restore/apply` still take the configuration JSON first, that the tool settings, tool group and skills fields keep their names, and that `vibe.acp.agent.LocalHarnessOptions` and `ModelConfigWriteParams.session_only` still exist; that the ACP `model` option still reports each model's name, description and `_meta.thinking_levels`, and that Vibe's `DEFAULT_CONTEXT_WINDOW` (what LearnHarness assumes for a listed model with no catalog entry and no documented window) is still 262144; then repeat the live checks (only LearnHarness tools listed, a direct `read` of an image path, a tool answer after more than 60 seconds, streaming, the tutor's prompt, `config.toml` unchanged after a model switch, cache reads on a second turn of the same history, and a research turn offered Vibe's `web_search` and answering with it) and add the version to `MISTRAL_VIBE_SUPPORTED_VERSIONS`. Research turns also depend on Vibe offering its native `web_search` to a client that declares no connector capability once `[tools.web_search].permission` is set explicitly (3.2.3: `effective_web_search_permission` in `vibe/app_server/_provided_tools.py`), so check that too, as well as that `tools.web_fetch.source = "off"` still removes Vibe's native `web_fetch` (`resolve_web_fetch_source` in `vibe/app_server/web_tools/_source.py`): without it Vibe lists that tool beside its refusal, and refuses a session that also bridges a tool of that name. 3.2.2 is not accepted: it has no native web search. Against 3.2.2, the 3.2.3 diff of `vibe`, `mistralai_vibe_local_harness` and `mistralai-vibe-harness` left every other hook unchanged; it moved web search and fetch from connectors to native tools.

The `tests/mistral-vibe-*.test.ts` suites use a scripted fake ACP agent ([`fake-vibe-acp.mjs`](../tests/fixtures/mistral-vibe/fake-vibe-acp.mjs)) that calls the real MCP bridge, and run the patch with a real Python against stand-ins for the Vibe modules it hooks. They cover adapter contracts, not live account eligibility, billing, or lesson quality.
