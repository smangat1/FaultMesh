# FaultMesh

FaultMesh is a local-first desktop application for observing, understanding, and reviewing AI-generated code as it is being written. It turns the waiting time during agentic coding into an interactive opportunity to follow implementation progress, inspect changes, and learn from recorded evidence.

**Watch the agent build. Highlight what you don't understand. Review what matters.**

FaultMesh is not a coding assistant, an IDE replacement, or a conventional Git diff viewer. It does not generate edits or manage your repository state. Instead, it runs alongside your coding agent, records what changed and when, links edits back to the prompt that triggered them, and lets you inspect diffs, test outcomes, and code selections in context.

## Application preview

### Prompt-level implementation review

Each prompt is grouped with its changed files, activity timeline, and recorded test outcomes so you can review what an agent actually modified and whether checks passed.

![Prompt overview in FaultMesh](docs/screenshots/01-prompt-overview.png)

### Historical code and split diff

Inspect recorded file changes in source, inline diff, or side-by-side split diff views, even when a session was imported from historical agent logs containing patches only.

![Split diff view in FaultMesh](docs/screenshots/02-split-diff.png)

### Highlight-to-review contextual popup

Select any line or block in a file or diff to inspect its recorded prompt context, preview a structured contextual question for external discussion, or request an optional local AI explanation.

![Selection contextual popup in FaultMesh](docs/screenshots/03-selection-context.png)

## Core capabilities

- **Live Codex activity monitoring:** Follow active Codex sessions alongside a watched project folder and view committed file changes as they arrive.
- **Incremental filesystem and agent-event ingestion:** Poll UTF-8 project files with metadata stability checks and ingest agent session transcripts without modifying the target repository.
- **Prompt-level implementation review:** Navigate sessions by prompt, inspect changed-file summaries, and drill into individual file edit groups and command runs.
- **Historical source and patch inspection:** View full before/after file snapshots when captured live, or inspect recorded unified patches when reviewing imported history.
- **Inline and split diffs:** Switch between source (via Monaco Editor), inline diff, and side-by-side split diff views.
- **Persistent recordings and historical revisions:** Store sessions in a local SQLite database with content-addressed file snapshots and exportable JSON bundles.
- **Recorded test outcomes and implementation failures:** Surface observed test executions, exit codes, and failure outputs alongside the edits that produced them.
- **Selection-specific contextual evidence:** Highlight code in any view to see the originating prompt, activity details, and surrounding diff context.
- **Optional local AI explanations:** Configure a local GGUF model via `llama.cpp` to explain selected code on demand. Recording and review work without any model installed.
- **Contextual question previews and exports:** Preview and copy a self-contained question packet containing the selected code, file path, checkpoint, and prompt context.

## How it works

FaultMesh separates local observation and storage in Python from the desktop interface in Electron and React:

```text
+-----------------------+      JSON / NDJSON (stdio)      +---------------------------+
|  Project Folder       | ------------------------------> |  Python Backend           |
|  ~/.codex/sessions    |                                 |  (faultmesh CLI)          |
+-----------------------+                                 |  - spectate & replay      |
                                                          |  - SQLite + content store |
                                                          |  - optional llama.cpp     |
                                                          +-------------+-------------+
                                                                        |
                                                                   IPC (fixed argv)
                                                                        |
                                                          +-------------v-------------+
                                                          |  Electron Main & Preload  |
                                                          |  (sandboxed path guard)   |
                                                          +-------------+-------------+
                                                                        |
                                                                        v
                                                          +---------------------------+
                                                          |  React + TypeScript UI    |
                                                          |  (Monaco Editor & diffs)  |
                                                          +---------------------------+
```

- **Python backend (`src/faultmesh/`):** Handles filesystem polling (`spectate`), Codex session discovery and parsing, SQLite metadata persistence, content-addressed file snapshot storage, and optional `llama.cpp` (`llama-server` / `llama-completion`) inference.
- **Electron shell (`ui/electron/`):** Manages the desktop window, native folder picker, and a strict IPC boundary. Project paths stay in the main process and backend commands are invoked with fixed argument arrays rather than shell interpolation.
- **Frontend (`ui/src/`):** Built with React, TypeScript, Vite, and Monaco Editor. Renders the session library, prompt overviews, source/inline/split diffs, and the selection contextual bar.

## Getting started

### Requirements

- **Operating system:** Verified on macOS (Apple Silicon). Linux and Windows are not yet verified end-to-end.
- **Python:** 3.11 or newer.
- **Node.js:** 22.12.0 or newer (with `npm`).
- **Optional:** `llama.cpp` (`llama-server` or `llama-completion`) and a local GGUF model if you want on-device code explanations.

### Installation

Clone the repository and install both the Python backend and the Electron frontend from a clean checkout:

```sh
git clone https://github.com/smangat1/FaultMesh.git
cd FaultMesh

python3 -m venv .venv
. .venv/bin/activate
python -m pip install -e '.[dev]'

cd ui
npm ci
cd ..
```

### Launch the desktop app

From the repository root:

```sh
./run-desktop.sh
```

Or from `ui/`:

```sh
npm run desktop
```

### Watching a project and using Codex

1. Click **Watch project** in FaultMesh and select your project directory.
2. Start or continue a Codex session in that same directory as you normally would.
3. FaultMesh discovers matching local Codex sessions and displays live file changes and prompt activity as they commit.
4. Click any prompt in the sidebar to open its overview, then select a changed file to switch between **Source**, **Inline diff**, and **Split diff** views.
5. Highlight any lines in the code or diff to inspect recorded context, copy a contextual question, or ask the optional local AI.

### Optional local AI setup

FaultMesh works without a language model. If you want local explanations for highlighted code:

1. Click **Local AI** in the top bar (or **Set up Local AI** from the selection popup).
2. Download a supported GGUF model through the setup drawer or point FaultMesh to an existing local `.gguf` file.
3. Ensure `llama.cpp` (`llama-server` or `llama-completion`) is available on your system.

## Privacy and local operation

- **Local storage:** Recordings, snapshots, and session metadata are stored locally under `~/.faultmesh/replay` (or a custom `--store` directory).
- **Read-only discovery:** History discovery inspects only `~/.codex/sessions` and `~/.claude/projects`. Watching a project reads only UTF-8 text files within the selected directory, skipping `.git`, dependency directories, binaries, and secret-like filenames.
- **No external telemetry or cloud AI:** FaultMesh does not transmit recordings, source code, or prompts to external services, and does not automatically call cloud AI APIs to explain code.
- **Sensitive data notice:** Recorded agent transcripts, command outputs, and source files may contain sensitive information such as credentials or proprietary code. FaultMesh applies best-effort pattern redaction before persistence, which reduces accidental exposure but is not a secrecy guarantee. Review exported JSON recordings before sharing them.

## Current limitations

- **Patch-only historical recordings:** Sessions imported from historical Codex logs contain unified patches rather than full before/after file bytes unless paired with a live capture or linked project snapshots.
- **Incomplete intermediate evidence:** Filesystem polling samples metadata at intervals; rapid intermediate edits between settled checkpoints are not captured.
- **Uncertain attribution:** Externally observed filesystem changes outside a paired tool hook cannot be conclusively attributed to the agent versus manual edits.
- **Local model accuracy:** Optional local language models can produce inaccurate or incomplete explanations. Explanations are advisory and separate from recorded evidence.
- **Agent support:** Live and historical session support targets Codex (`~/.codex/sessions`). Claude Code history import currently recognizes only its documented provisional format.
- **Platform verification:** Tested on macOS (Apple Silicon). Linux and Windows desktop execution have not been verified.

## Development and testing

Run the Python checks from the repository root:

```sh
.venv/bin/ruff check .
.venv/bin/mypy
.venv/bin/pytest -m 'not container'
```

Run the frontend and Electron tests and build the production bundle from `ui/`:

```sh
cd ui
npm test
npm run build
```

Docker-based sandbox integration tests (`tests/integration/*_container.py`) require a running Docker daemon and `FAULTMESH_RUN_CONTAINER_TESTS=1`.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/testing.md](docs/testing.md) for additional developer details.

## License

Apache License 2.0. See [LICENSE](LICENSE). Optional GGUF models downloaded or configured by the user are governed by their own third-party licenses and are not redistributed with FaultMesh.
