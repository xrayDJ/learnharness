# Docling

LearnHarness can read PDFs on this computer with IBM's [Docling](https://github.com/docling-project/docling) and its **Granite Docling V2** vision-language model: scanned pages, slide decks, tables and equations (as LaTeX), with no API key and nothing sent anywhere. It is optional and installed by `scripts/local.sh setup`.

## Where PDF text comes from

| Where | Order |
| --- | --- |
| Notes import, the PDF reading job | Mistral OCR (with a Mistral key, unless turned off in Settings) → Docling → built-in extraction |
| Researcher's downloaded PDFs, plugin document conversion | Docling → built-in extraction |

Each step falls back to the next when it is unavailable or fails, and the notice or activity line says why. Built-in extraction (pdfjs) reads only a PDF's text layer, so it cannot read scanned pages. pdfjs still counts pages and renders them when the tutor looks at figures (`pdf_render`).

The researcher's tools must answer within 30 seconds, so a downloaded PDF is converted in the background: until Docling is done, the researcher reads the built-in text, and each result says which source it came from.

## Install

Run `scripts/local.sh setup` and answer step **5/7 PDF reading (Docling)**. It needs [uv](https://docs.astral.sh/uv/). Setup:

1. Creates a Python environment in `<app data>/runtimes/docling/venv` with docling-serve and the PyTorch build for this computer:
   - NVIDIA GPU (`nvidia-smi` works): PyTorch with CUDA.
   - AMD GPU (found in `/sys/class/kfd`): PyTorch for ROCm from [AMD's TheRock](https://github.com/ROCm/TheRock) builds for that GPU (for example `gfx1151`). ROCm comes inside the environment; no system ROCm is needed. If TheRock has no build for the GPU, setup installs the CPU build.
   - macOS: PyTorch with Apple GPU support.
   - Anything else: the CPU build.
2. Fetches the model size you choose into `<app data>/models/docling/`, downloading only files that are missing or have changed; choosing the size already installed keeps its files as they are. Switching sizes later removes the other one.

   | Choice | Download | Speed (15-page paper) |
   | --- | --- | --- |
   | Granite Docling V2 500M | about 1 GB | about 4 s/page on a GPU, 30 s/page on a CPU |
   | Granite Docling V2 2B | about 5 GB | about 13 s/page on a GPU |

3. Checks that PyTorch can compute on the GPU. If it can't, Docling uses the CPU.
4. Writes `runtimes/docling/runtime.json` last, so a half-finished install is never used.

The environment takes several GB (PyTorch). Rerun setup to keep, switch or reinstall. `<app data>` is `~/.config/LearnHarness` on Linux and `~/Library/Application Support/LearnHarness` on macOS.

**Settings → Providers → PDF reading** shows the model and device, or why Docling isn't usable. Set `LH_DOCLING=0` to turn it off without uninstalling it.

## How it runs

LearnHarness starts its own docling-serve when the first PDF needs it, and talks to it only through the official [`@docling/docling-client`](https://github.com/docling-project/docling-ts) package:

- **Private:** it listens on `127.0.0.1` with a random key per start; its web UI, API docs and remote services are off. It runs offline (`HF_HUB_OFFLINE=1`) on the downloaded weights and never downloads anything.
- **One PDF at a time,** the whole document in one conversion. On a GPU the 500M model reads 16 pages at once (about 2.5× faster than Docling's default of 4 on a 15-page paper) and the 2B model 4. On a CPU both read 4, and Docling uses all logical cores but 2, so the computer stays usable. The text is saved by the PDF's content hash in `<app data>/data/cache/docling/<model>/`, so the same PDF is instant next time.
- **Blank pages:** a page on which nothing is drawn gets empty text, because the model can invent text for an empty page.
- **Failing pages:** the model sometimes writes broken markup for a page (in tests, a diagram). docling-serve then returns the other pages and names the bad one, and only that page is converted again, up to 3 tries in all; after that its text comes from built-in extraction, and the notice names it (for example "Page 3 came from built-in extraction."). If a failure names no page, LearnHarness splits the range in half until the bad pages stand alone.
- **Cancelling** a read stops docling-serve (it cannot cancel a conversion); the next PDF starts a new one.
- It stops after 10 minutes without work, and when LearnHarness quits.

Code: [`src/agent/docling/`](../src/agent/docling/) (runtime resolution, server, reader), [`scripts/docling-check.ts`](../scripts/docling-check.ts) (setup's check).
