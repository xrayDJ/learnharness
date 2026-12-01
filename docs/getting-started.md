# Getting started

This fork is installed from its own checkout, not from upstream's downloads: clone it, run `scripts/local.sh setup`, then open LearnHarness from your app menu. Setup builds the desktop app from the checkout and installs it, replacing any installed LearnHarness. On Debian-family Linux that is a `.deb` (it asks for your password); on other Linux distros it is an AppImage in `~/.local/bin` with a menu entry; on macOS it is an unsigned build in `/Applications`. You need Node.js 24 or newer and npm. Your data stays in the app's usual folder (`~/.config/LearnHarness` on Linux, `~/Library/Application Support/LearnHarness` on macOS).

**The installed app never updates itself.** The original project's builds update from its own releases, and that would replace this fork, dictation included. To get a newer version, pull this repository (or merge upstream into it, a deliberate `git fetch upstream && git merge upstream/main`), then run `scripts/local.sh setup` again. For working on the code itself, see [Development](development.md).

## Connect models

Open **Settings → Providers** and configure a connection:

- **Provider API keys:** use your own account and pay that provider's rates.
- **Subscription connections:** ChatGPT, GitHub Copilot, and Grok use their respective sign-in flows and account limits. They do not silently fall back to API-key billing.
- **[Claude Code](claude-code.md):** use a separately installed and authenticated CLI. Its own configuration controls routing and billing; this is not a subscription-only guarantee.
- **[Custom endpoint](custom-providers.md):** connect one OpenAI-compatible server, including a local model server. LearnHarness does not install or download models.

Choose **Strong**, **Cheap**, and **Vision** models in Settings. There are no factory model selections. New sessions start with Strong; background roles use their assigned slots or role overrides. A model selected inside an existing session belongs to that session and does not change background-role choices.

Optional web search supports Tavily, Brave, Exa, Firecrawl, and hosted Ollama search; configure a key for the engine you want to use. Research can still fetch known URLs without a search key. Dictation is local on this fork; see below.

## Start a session

Choose **Teach** and describe what you want to understand. The agent probes your starting point, presents a plan, and teaches through explanations and checks. Reply naturally to accept or revise the plan.

Use the thinking fields to explain your reasoning, uncertainty, or reaction—not only your selected answer. You can type or dictate. Your confidence is self-reported, not an independent assessment.

Choose **Practice** for problems rather than a lesson. Start from selected graph material or describe material directly. Submit your thinking as you work; the model's committed solution is revealed when the problem concludes. Use **Next problem** when ready to continue.

Sessions are saved locally, including earlier messages when context is compacted. The [keyboard guide](keyboard.md) covers submission, focus, question controls, and cancellation.

## Dictation

1. Run `scripts/local.sh setup` (see the top of this page). Besides building and installing the app, it installs the transcribe-cpp speech runtime for your machine into the app's `runtimes` folder, and asks for a streaming speech model. Models are never downloaded: give the path to a GGUF and setup links it into the app's `models` folder, or put one there yourself. The app then starts the speech bridge on `ws://127.0.0.1:8765` by itself whenever it runs. There is no cloud transport and no key to add. `GET /api/dictation/status` on the app's server says whether dictation is available and, if not, why. `scripts/local.sh run` opens the app and `scripts/local.sh stop` quits it, the same as the menu. Advanced: a self-built transcribe.cpp runtime works only when the app is launched from a shell with `LH_STT_RUNTIME_DIR` exported. The runtime design is in [the implementation plan](local-stt-implementation-plan.md).
2. Choose the language in **Settings → Providers → Dictation**. **Multilingual** supports automatic recognition and mixed-language speech.
3. Use the microphone or **Mod+D** to start and stop. Recognized text lands in the focused field as you speak; review it before sending.

Audio never leaves the machine: frames go to the loopback bridge and nowhere else. A bridge that is not running appears as a connection error on the dictation button rather than a key prompt.

## Use local files in a session

In the desktop app, use the paperclip's **Files** or **Folder** choice, or drag files/folders into the content area, to insert their local paths. Files supports any file type and multiple selections; Folder attaches one directory path, including an empty folder, without expanding or reading its contents. Newly picked or dropped known folders get a trailing directory separator so their Folder icon survives saved messages and reloads; files stay unchanged. Older unmarked paths are not retrospectively classified. The agent can then locate/read supported content on the machine running LearnHarness under the existing file-access guards; attaching a path does not grant permissions. This is **not an upload**: originals stay where they are. Ordinary browsers cannot expose these local paths through the picker or drag-and-drop; you can paste a full path instead.

The teacher can show a local raster image or request an annotated visual based on it. It can also annotate a figure on a page of a local PDF, such as a diagram on a lecture slide: the visual maker crops the figure from that page itself, so you don't have to screenshot it. Displayed/annotated pictures are saved as session-owned snapshots, so those saved results no longer depend on the original file. This does not snapshot every file attachment. Offline regression tests cover snapshot/payload behavior, not the quality of model-generated annotations.

File tools are read-only but have broad filesystem access under the server's user; they are not confined to a selected folder. The sensitive-path guard blocks known credential/private locations, not all sensitive content. Review what you make available: file content read by an agent may be sent to its configured model provider. See [file-access boundaries](architecture.md#file-access-and-external-services).

## Extract into the graph

For lessons, attach material to a session instead. Use the graph's **Extract files… → Files** or **Folder** picker for Markdown, plain text, or PDFs. This is a separate import flow, not the session's path attachments. Extract files accepts `.txt`, `.md`, `.markdown`, `.rst`, `.org`, `.adoc`, `.tex` and `.pdf` (any letter case); other extensions are turned away with a short message. Each supported file is uploaded for processing; folders organize imported sources.

- Files are limited to **25 MiB each**. Imports queue independently, with up to three files in flight.
- Within the accepted extensions, PDFs are recognized by their `%PDF-` header. With a **Mistral API key** saved under Keys, the PDF's text comes from Mistral document OCR (whole document, model `mistral-ocr-latest`) — scanned and image-only pages are readable, equations may be reformatted, and the notice names the model. Without a key, or when the OCR call fails, pages are converted locally with pdfjs: image-only pages are skipped and counted, and the reason is reported. Check the import's notices either way; OCR text can be wrong.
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
