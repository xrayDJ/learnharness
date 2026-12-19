# Getting started

This fork is installed from its own checkout, not from upstream's downloads: clone it, run `scripts/local.sh setup`, then open LearnHarness from your app menu. Setup builds the desktop app from the checkout and installs it, replacing any installed LearnHarness. Setup can also install [Docling](docling.md) for reading scanned PDFs on this computer. On Debian-family Linux that is a `.deb` (it asks for your password); on other Linux distros it is an AppImage in `~/.local/bin` with a menu entry; on macOS it is an unsigned build in `/Applications`. You need Node.js 24 or newer and npm. Your data stays in the app's usual folder (`~/.config/LearnHarness` on Linux, `~/Library/Application Support/LearnHarness` on macOS).

**The installed app never updates itself.** The original project's builds update from its own releases, and that would replace this fork, dictation included. To get a newer version, pull this repository (or merge upstream into it, a deliberate `git fetch upstream && git merge upstream/main`), then run `scripts/local.sh setup` again. For working on the code itself, see [Development](development.md).

## Connect models

Open **Settings → Providers** and configure a connection:

- **Provider API keys:** use your own account and pay that provider's rates.
- **Subscription connections:** ChatGPT, GitHub Copilot, and Grok use their respective sign-in flows and account limits. They do not silently fall back to API-key billing.
- **[Claude Code](claude-code.md):** use a separately installed and authenticated CLI. Its own configuration controls routing and billing; this is not a subscription-only guarantee.
- **[Mistral Vibe](mistral-vibe.md):** use a separately installed and signed-in Vibe CLI with the models it lists, Mistral-hosted or added in its own configuration. Vibe controls routing and billing.
- **[Custom endpoint](custom-providers.md):** connect one OpenAI-compatible server, including a local model server. LearnHarness does not install or download models.

Choose **Strong**, **Cheap**, and **Vision** models in Settings. There are no factory model selections. New sessions start with Strong; background roles use their assigned slots or role overrides. A model selected inside an existing session belongs to that session and does not change background-role choices.

If a model search has no matches, use **Refresh** under the no-match message to explicitly check Pi for new models from supported, configured API-key providers. The same refresh is available under **Settings → Agent → Model catalog**. It does not run automatically.

In the desktop setup dialog, a connected ChatGPT account can still have an unavailable model catalog. If setup reports that error, use **Retry** to reload the catalog once the connection recovers.

For optional web search, add a key in **Settings → Providers → Search**. Under **Settings → Agent → Search engine**, Automatic uses the first configured service in this order: Tavily → Brave → Exa → Firecrawl → hosted Ollama → DeepSeek Search. Select a specific engine to use only that service. Research can still fetch known URLs without a search key.

To use DeepSeek Search, enter a [DeepSeek API key](https://platform.deepseek.com/api_keys) in its Search row, even if you already configured a DeepSeek model. Queries go to DeepSeek, which [charges your account for each successful search with results](https://api-docs.deepseek.com/guides/search/#billing). The app's model usage totals do not include these search fees. Dictation has its own engine selection below.

## Start a session

Choose **Teach** and describe what you want to understand. The agent probes your starting point, presents a plan, and teaches through explanations and checks. Reply naturally to accept or revise the plan.

Use the thinking fields to explain your reasoning, uncertainty, or reaction—not only your selected answer. You can type or dictate. Your confidence is self-reported, not an independent assessment.

Choose **Practice** for problems rather than a lesson. Start from selected graph material or describe material directly. Submit your thinking as you work; the model's committed solution is revealed when the problem concludes. Use **Next problem** when ready to continue.

Sessions are saved locally, including earlier messages when context is compacted. The [keyboard guide](keyboard.md) covers submission, focus, question controls, and cancellation.

To save a readable transcript, right-click a teaching or practice session in the sidebar and choose **Export as Markdown**. The export includes recorded learner answers, thinking (including reading notes and practice working), offered and selected question options (and any written Other answer), self-reported confidence when available, and the correct options, explanations, or reference answers revealed after submission. Session and message times use the server's local time zone (your machine in the desktop app), with a numeric UTC offset and seconds precision. It does not include model reasoning, image attachments, or separate side-question conversations. Option letters and chosen or correct markers stay inline with ordinary text. They appear above labels that begin with a blank line, a pipe (`|`), or a Markdown block such as a code block, a table, or a footnote definition. They also appear above a label if adding the markers inline would turn its text into a table. Older sessions may not have all these fields. Review the transcript for private information before sharing it.

## Dictation

Choose an engine under **Settings → Providers → Dictation**. Existing Deepgram setups continue to work without changing settings; otherwise choose an engine explicitly, even if you already have API keys for other services. An installation that predates engine selection — a local-only setup whose settings hold a dictation language but no engine — also needs that one choice: nothing is migrated silently, so dictation reports "Choose a dictation engine in Settings" until you pick the local bridge.

| Engine | Setup and audio processing |
| --- | --- |
| Deepgram | Add a [Deepgram API key](https://console.deepgram.com/) with the **Member role or higher** and choose a language. Audio streams directly from the browser to Deepgram using a [short-lived token](https://developers.deepgram.com/reference/auth/tokens/grant). A `403` while obtaining a token may mean the key's role is insufficient. |
| Parakeet (on-device) | Click **Download** to install the [speech model](parakeet-model.md) (about 670 MB). No API key or bundled model; recognition runs on the machine running LearnHarness and automatically identifies one of 25 European languages. The model can be removed from the same settings. |
| Local bridge (transcribe.cpp) | Run `scripts/local.sh setup` (see the top of this page) to install the transcribe-cpp speech runtime into the app's `runtimes` folder and point it at a GGUF model, which setup links into `models/`; models are never downloaded. The app starts the bridge on `ws://127.0.0.1:8765` by itself. Any ASR GGUF works: a streaming model commits words in the field while you speak, and a non-streaming one is decoded in windows as they fill (at most 30 seconds of audio each, so the first words of a long note can appear before you stop). Audio never leaves the machine. `GET /api/dictation/status` says whether the bridge is available, which model it picked and whether it is streaming or windowed, and — if not — why. Advanced: a self-built runtime works only when the app is launched with `LH_STT_RUNTIME_DIR` exported, and `LH_STT_BACKEND` selects the compute device. The runtime design is in [the implementation plan](local-stt-implementation-plan.md). |
| Custom transcription server | Enter the full OpenAI-compatible API base URL (for example `http://localhost:8000/v1`), model name, and optional API key. LearnHarness sends audio to `<base URL>/audio/transcriptions`. Localhost is the machine running LearnHarness, not necessarily your browser's machine. Changing the base URL clears the transcription server key. |
| OpenAI | Add an OpenAI API key or reuse your existing OpenAI model key. Audio is sent to OpenAI. |
| Groq | Add a Groq API key or reuse your existing Groq model key. Choose a Whisper model. Audio is sent to Groq. |

Use the microphone or **Mod+D** to start and stop. Review the text before sending. **Esc cancellation discards the pending transcript**; stop normally to keep it. Deepgram's language selector offers its supported regional choices and **Multilingual** recognition. OpenAI, Groq and custom servers receive a generic language hint (for example English rather than British English); **Automatic** sends no hint, and support depends on the model or server. The bridge maps your saved language onto what its GGUF model speaks — a model that does not distinguish regions gets the base code, e.g. `it` for Italian (Italy) — and refuses a language it cannot speak rather than silently substituting English. Switching engines retains your saved language choice. Parakeet selects its language automatically. Every engine except the local bridge delivers its transcript when you stop, with a ten-minute recording limit for the batch engines. The bridge delivers as it goes: a streaming model commits while you speak, and a non-streaming model is decoded in windows that are cut at quiet points, so long dictations show text before you stop. The selected engine is checked before capture starts. No recording silently falls back to another engine. If transcription fails during a send, the send stops and the error and existing draft remain; already finalized words, from Deepgram or the bridge, are kept.

## Use local files in a session

In the desktop app, use the paperclip's **Files** or **Folder** choice, or drag files/folders into the content area, to insert their local paths. Files supports any file type and multiple selections; Folder attaches one directory path, including an empty folder, without expanding or reading its contents. Newly picked or dropped known folders get a trailing directory separator so their Folder icon survives saved messages and reloads; files stay unchanged. Older unmarked paths are not retrospectively classified. The agent can then locate/read supported content on the machine running LearnHarness under the existing file-access guards; attaching a path does not grant permissions. This is **not an upload**: originals stay where they are. Ordinary browsers cannot expose these local paths through the picker or drag-and-drop; you can paste a full path instead.

When the teacher reads an image, open its **READ** trace to see a small preview once the result is saved. Click the preview to open the same full-size viewer used for pasted images. After clicking the READ trace, with its summary focused, use Down and Up to move between the summary and previews, then Enter or Space to open a focused preview. Close the viewer with **Esc** or its X. This works in older chats that already have stored image attachments, even if the original files have moved.

The teacher can also show a local raster image inline or request an annotated visual based on it. It can also annotate a figure on a page of a local PDF, such as a diagram on a lecture slide: the visual maker crops the figure from that page itself, so you don't have to screenshot it. Displayed/annotated pictures are saved as session-owned snapshots, so those saved results no longer depend on the original file. This does not snapshot every file attachment. Offline regression tests cover snapshot/payload behavior, not the quality of model-generated annotations.

File tools are read-only but have broad filesystem access under the server's user; they are not confined to a selected folder. The sensitive-path guard blocks known credential/private locations, not all sensitive content. Review what you make available: file content read by an agent may be sent to its configured model provider. See [file-access boundaries](architecture.md#file-access-and-external-services).

## Extract into the graph

For lessons, attach material to a session instead. Use the graph's **Extract files… → Files** or **Folder** picker for Markdown, plain text, or PDFs. This is a separate import flow, not the session's path attachments. Extract files accepts `.txt`, `.md`, `.markdown`, `.rst`, `.org`, `.adoc`, `.tex` and `.pdf` (any letter case); other extensions are turned away with a short message. Each supported file is uploaded for processing; folders organize imported sources.

In **Chains**, use a folder row's **New subfolder** button to name a child folder. Press Enter to create it or Escape to cancel. Drag sources or folders into the hierarchy to reorganize them. These folders are shared with the session sidebar; they do not move your original files or duplicate graph nodes.

- Files are limited to **25 MiB each**. Imports queue independently, with up to three files in flight.
- Within the accepted extensions, PDFs are recognized by their `%PDF-` header. With a **Mistral API key** saved under Keys, the PDF's text comes from Mistral document OCR (whole document, model `mistral-ocr-latest`) unless you turn off **Settings → Providers → PDF reading → Mistral OCR** — scanned and image-only pages are readable, equations may be reformatted, and the notice names the model. Without a key, or when the OCR call fails, the PDF is read on this computer by [Docling](docling.md) if `scripts/local.sh setup` installed it (scans included; the notice names the model). Otherwise pages are converted with the built-in text extraction: image-only pages are skipped and counted, and the reason is reported. Check the import's notices either way; OCR text can be wrong.
- Other files are read as UTF-8. A zero byte in the first 8 KiB causes rejection before source registration or model calls. This catches many binary files renamed to `.txt`, but is not complete binary detection; UTF-16 text is not decoded correctly and is often rejected. Save text as UTF-8.
- Imported text then goes through model-based proposition/chain extraction. Local PDF conversion does not make the whole import offline.
- Completed chunks survive later failures. Retry is explicit and reprocesses the file; unchanged content is not automatically skipped. The file queue does not survive a page reload.

The graph stores propositions and reasoning chains with source provenance, **not mastery scores**. A proposition's presence is not proof that you understood or retained it. Automatic session extraction can be disabled independently of graph rendering.

## Data, privacy, and usage

Chats, graph records, settings, and credentials live on your machine. Packaged desktop data normally lives under:

| OS | Learning-data folder |
| --- | --- |
| macOS | `~/Library/Application Support/LearnHarness/data` |
| Windows | `%APPDATA%\LearnHarness\data` |
| Linux | `$XDG_CONFIG_HOME/LearnHarness/data`, or `~/.config/LearnHarness/data` |

API-key files sit beside `data`, not inside it. They are plaintext with restrictive file permissions, not an encrypted vault. Keep complete profiles private; do not share credential files or raw debug captures in bug reports.

**Local storage does not mean local-only processing.** Configured models, subscription/CLI services, and web research receive content. Dictation is the exception on this fork: it stays on the loopback bridge. A local custom model is a separate setup choice, not an offline guarantee for other enabled services.

Click the context/cost row beneath the composer for Session stats. Dollar figures estimate known API costs; subscription, CLI, and custom-endpoint usage are not treated as free. See [context, caching, and costs](compaction-accounting.md) for the details.

This fork's app does not update itself (see the top of this page); the update setting under **Settings → General** has no effect. Pull and rerun `scripts/local.sh setup` instead. Report problems through [GitHub Issues](https://github.com/amosblomqvist/learnharness/issues), with reproduction steps and the app/OS version rather than private learning records or keys.
