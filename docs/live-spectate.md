# Live spectate foundation

## Decision and local-only data flow

Live spectate is an explicitly enabled, read-only observer for bounded UTF-8 file changes. The engine uses
standard-library polling rather than an OS event dependency. Polling behaves consistently across
supported platforms, makes atomic-save and debounce behavior deterministic in tests, and adds no
native package. It opens no HTTP server, WebSocket, socket, or network port.

The desktop flow is one way:

1. The user chooses an existing directory through Electron's native folder dialog.
2. Electron main keeps the resolved path private and returns only an opaque project handle plus a
   display name.
3. Nothing starts until the user explicitly starts watching that selected project.
4. Electron main spawns the fixed `faultmesh spectate <validated-root>` command, validates bounded
   newline-delimited JSON from stdout, and forwards valid records to the renderer.
5. The renderer can request choose/start/stop and subscribe to facts. It cannot provide a path,
   invoke a command, read arbitrary files, open a URL, or access Node.js.

The poller checks filesystem metadata and reads only files with a candidate change. After the
quiet interval, it accepts bytes only if the file still matches the sampled metadata and remains
stable during the read. Diffs compare actual observed versions. Intermediate writes between
samples are unavailable. Rename classification requires matching filesystem identity and bytes.

The watcher stores its baseline and settled batches in the existing replay store. A
`session_started` record reports the replay session ID, and each `file_changed` record identifies
its replay checkpoint and observation time. Stop with EOF or SIGTERM. A restarted watcher records
a fresh baseline, and committed checkpoints from the previous run remain exportable after an
interruption.

```sh
faultmesh spectate /path/to/project --store /path/to/replay-store
faultmesh replay-export SESSION_ID --store /path/to/replay-store --out recording.json
```

An agent can append a decision while the watcher is running:

```sh
faultmesh log-decision SESSION_ID "Use the existing replay adapter" \
  --category implementation --rationale "Keep the change local" \
  --request-id replay-adapter-1 --store /path/to/replay-store
```

Only the recording ID and objective are required. Use repeatable `--alternative` options and
`--expected-outcome` when relevant. The receipt includes the assigned ID, time, and sequence.
Reuse the same request ID to retry the same decision. The replay sequence records commit order.
Decisions carry `agent_stated` provenance and contain no filesystem or test evidence.

### Observe an active Codex session

Start watching a project in FaultMesh Desktop or use the CLI below. Start or continue Codex
normally in that project. FaultMesh discovers matching recent sessions from the local Codex
catalog and follows their transcripts read-only. There is no skill or model setup.

From the checkout, run `./run-desktop.sh` and choose **Select project**. The live review shows
committed activity as it arrives. Select a changed file to inspect its recorded checkpoint in
Monaco. The latest event can advance while the selected checkpoint stays open.

```sh
faultmesh spectate /path/to/project --store /path/to/replay-store
faultmesh replay-records RECORDING_ID --after 0 --store /path/to/replay-store
faultmesh replay-live-context RECORDING_ID --store /path/to/replay-store
```

The watcher publishes `RECORDING_ID` as its `replay_session_id`. Restarting a project watcher
in the same store continues its latest Codex-bound recording, with a fresh filesystem snapshot
and an explicit observation gap for the downtime. Use `--no-codex` to watch only files,
`--resume-recording RECORDING_ID` to select a previous watcher recording explicitly, or
`--new-recording` for a fresh recording. Each Codex thread belongs to one recording per store.

Live observation supports paginated rollouts from Codex `0.171.0-alpha.13.2`. For a custom
transcript, `faultmesh observe-codex RECORDING_ID CODEX_THREAD_UUID --rollout PATH` remains
available. Place custom transcripts outside the watched project. The evidence query accepts
`--thread CODEX_THREAD_UUID` when a recording contains multiple threads. It includes source IDs
for recent public activity and labels historical file diffs as independent project context.

### Optional Codex skill

From the project where you run Codex, copy the skill from the FaultMesh checkout into that
project's skill directory. This command leaves an existing skill of the same name in place.

```sh
faultmesh_checkout=/absolute/path/to/FaultMesh
mkdir -p .agents/skills
test ! -e .agents/skills/faultmesh && test ! -L .agents/skills/faultmesh &&
  cp -R "$faultmesh_checkout/skills/faultmesh" .agents/skills/faultmesh
```

Start a Codex session in that project. Invoke `$faultmesh` once, provide the watcher’s
`replay_session_id`, project root, and any custom store path, then describe the coding task.
If you want a new recording, identify the project root explicitly and ask to start one.
If Codex uses a workspace-write sandbox and the selected store is outside the project, launch
Codex with `--add-dir /absolute/path/to/replay-store` to allow writes to that store.
Use `faultmesh replay-export` as shown above to retrieve the decisions. After resume or context
compaction, repeat the invocation and recording details if the binding was lost.

To uninstall, move the installed `.agents/skills/faultmesh` folder outside the project's
`.agents/skills` directory. You can restore it by moving it back. Ordinary recording works
independently of skill installation.

## `spectate-1.1` records

Every stdout line is one JSON object with `schema_version`, `session_id`, an increasing `sequence`,
UTC `emitted_at`, and an `event` discriminator. Event-specific models live in
`src/faultmesh/spectate/models.py`; `docs/fixtures/spectate-stream-example.ndjson` is a small example.

| Event | Meaning |
|---|---|
| `session_started` | Opt-in session facts, limits, and ignore policy. It says tests were not rerun. |
| `initial_snapshot` | Deterministically ordered file hashes and the matching V3 file/symbol IDs. |
| `file_changed` | Stable create/modify/delete/rename fact, line ranges, and affected existing IDs. |
| `source` | Exact UTF-8 source for the stable version, or an explicit bounded skip reason. |
| `diff` | Unified hunks with old/new coordinates against the previous stable version. |
| `structure_update` | One-file file/symbol data and added/modified/removed node deltas. |
| `relationship_update` | V3-shaped static edges, unresolved references, external modules, and stale/partial facts for the settled snapshot. |
| `evidence_stale` | Loaded V2 evidence whose containing-file hash no longer matches. |
| `watch_error` | Explicit read, parse, permission, or configured-bound outcome. |
| `root_missing` | The selected root disappeared, moved, unmounted, or became inaccessible. |
| `session_ended` | Clean terminal reason such as stdin close, SIGTERM, stop, or missing root. |

Records describe filesystem observations without assigning authorship or running tests.

## Default bounds and exclusions

Defaults include 2,000 files, 512 KiB per file, 32 MiB per snapshot, and 512 MiB of stored content.
The default active polling and debounce intervals are 100 ms and 250 ms. Polling backs off to
400 ms after a quiet second. Read failures and content bounds
produce explicit gaps or skips. The watcher shares replay capture rules for text, secret-like paths,
dependencies, artifacts, recording files, and symlinks.

## Legacy optional structure and evidence behavior

The ordinary watcher emits file metadata with no AST analysis. In legacy Python structure mode,
file IDs remain `file:<project-relative-path>` and symbol IDs come from the existing structure
indexer. A stable changed file alone is re-indexed. The relationship event reuses the V3
`StaticEdge`, `UnresolvedReference`, and external-module shapes and parses only the watcher's
already-bounded in-memory bytes; it never imports or executes watched code. Changed ranges overlap
a symbol when
`range.start <= symbol.end_line` and `range.end >= symbol.start_line`, the same rule used by V3 Git
changes. If an edit is temporarily invalid Python, the update records the parse error and retains
the last good symbols and relationships so the map does not collapse. Every such relationship
event names the path plus its last-good and current SHA-256 values in `stale_paths`; the retained
structure is never presented as current. Recovery emits the real symbol delta and fresh
relationships. Deleted nodes are IDs in the delta; static relationships remain AST claims only.

When optional V2 evidence is loaded, its observed-symbol `content_sha256` is compared only with the
containing file hash. A mismatch emits `evidence_stale`; it does not rerun or reinterpret evidence.

## Live map binding

The renderer reduces `initial_snapshot`, `structure_update`, and `relationship_update` records into
the same V3 structure shape used by imported data, then delegates graph construction to the existing
`ImportedAdapter`. There is no parallel fixture contract: starting a watch replaces the sample or
imported structure with the watched project's file clusters, symbols, unresolved references, and
static edges. The live session ID is the dataset identity, so a new watched project fits the entire
map while settled changes update nodes and edges without resetting the current camera or rearranging
existing positions.

The header labels the dataset as `Live: <folder>` while the watcher is running. Stop, root loss, and
terminal errors keep the final map only as `Stopped · last known`; they never leave it labeled live.
Changed V3 IDs are highlighted directly on that map. Parse failures keep last-good nodes and edges,
mark the affected file and symbols as stale, and pair that structure with the current source fact.
The source/diff panel uses only ordered engine events. Node source snippets are sliced only when the
already-received source record hash matches the current containing-file hash.

Live mode does not fabricate test evidence. If explicit V2 evidence was imported before watching,
the adapter retains it and applies the existing containing-file hash checks; otherwise the live map
is presented as structure-only with the explicit note that tests were not rerun.

## Threat model

The selected project and child output are untrusted. Main-process path validation rejects missing,
non-directory, symlinked, or out-of-root targets. The child inherits Git's existing safety posture
only if Git facts are requested; live diffs themselves do not invoke Git. Child stdout is line- and
schema-bounded, malformed records are not forwarded, and the child is terminated on stop, window
close, app quit, or crash cleanup.

The renderer runs with `contextIsolation: true`, `sandbox: true`, and `nodeIntegration: false`.
Preload exposes only `chooseProjectFolder()`, `startWatch()`, `stopWatch()`,
`onSpectateEvent(callback)`, and `requestSource(fileId)`. IPC handlers require the main frame and the
exact packaged local page. Unknown channels have no handler. The renderer never receives the root
path and cannot choose a command or arguments.

## Known gaps

- Polling observes stable versions, not every transient byte write. That is deliberate.
- Rename detection is best-effort from inode and content identity; a delete/create pair can remain
  two facts when identity is ambiguous.
- Native dialog and process lifecycle behavior must be checked per desktop platform. There is no
  automatic OS notification or OS-level popup.

## Verified `spectate-1.1` relationship CLI demonstration

On 2026-10-26 the real CLI watched a disposable two-file project. `consumer.py` imported and called
`provider.target`; stdin was then closed to stop the session cleanly. The actual relationship record,
reduced only to the fields relevant to the static cross-file edge, was:

```json
{"schema_version":"spectate-1.1","sequence":3,"event":"relationship_update","complete":true,"partial_reasons":[],"stale_paths":[],"edges":[{"kind":"possible_call","source_id":"symbol:consumer.py:caller","target_id":"symbol:provider.py:target","callsite_path":"consumer.py","confidence":"resolved","resolution_reason":"import_binding"}]}
```

The CLI did not import or execute either watched module. Automated engine tests cover relationship
updates across settled create, modify, delete, and rename operations; syntax error and recovery;
last-good hash labeling; secret and symlink exclusion; file/read limits; debounce coalescing; and
contiguous sequence ordering.

## Verified live map binding macOS demonstration

On 2026-10-27 the real Electron app watched a throwaway copy of
`examples/vscode_playground`, the deterministic cross-file project merged through PR #9. The live
initial snapshot replaced the sample workspace with six file clusters, 15 symbols, and 43 static
edges. No tests were run or inferred. The checked rendered pixels show the truthful live label and
whole-project map in the [initial live map](screenshots/live_map_playground_banner_macos.png).

The repository's `scripts/spectate_demo_editor.py` then ran as a separate process against that copy.
A stable `TAX_RATE` edit highlighted `file:src/playground/config.py` without refitting the existing
map and produced the quiet [change banner](screenshots/live_map_playground_edit_macos.png). Opening
the banner displayed the engine's exact current text and
[diff against the previous stable snapshot](screenshots/live_map_playground_source_diff_macos.png).

The editor next introduced invalid syntax in `pricing.py`. The rendered
[parse-error state](screenshots/live_map_playground_parse_error_macos.png) kept the last-good file
and symbol nodes visibly marked as stale while showing the current invalid source and exact diff.
The same external editor restored valid syntax, created `discount.py`, and deleted it; the map
recovered and processed the deletion. Finally, Stop terminated the watcher and retained the final
map only as [stopped / last known](screenshots/live_map_playground_stopped_macos.png), including the
truthful deleted-file source state.

These screenshots are real pixels from the macOS desktop run, not mocks. They verify only the
observed macOS Electron flow; they make no Linux, Windows, native file-event, test-execution, or
dynamic call-flow claim.

## Legacy `spectate-1.0` macOS demonstration

On 2026-10-26 the real CLI watched a throwaway copy of `examples/buggy_python_project` outside the
repository while `scripts/spectate_demo_editor.py` ran as a separate process. The editor process did
an in-place save, an atomic temp-file rename-over save, function addition, function removal, syntax
error, syntax recovery, file deletion, and new-file creation. The watcher produced 34 contiguous
records and exited cleanly. Selected actual stdout records, reduced to the fields relevant to each
assertion, were:

```json
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":1,"event":"session_started"}
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":3,"event":"file_changed","path":"src/buggy_python_project/bounds.py","kind":"modified","parse_ok":true,"changed_line_ranges":[{"start_line":6,"end_line":6}],"parse_error":null}
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":14,"event":"structure_update","path":"src/buggy_python_project/bounds.py","parse_ok":true,"added_symbol_ids":["symbol:src/buggy_python_project/bounds.py:live_demo_added"],"removed_symbol_ids":[],"kept_last_good_symbols":false,"parse_error":null}
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":19,"event":"file_changed","path":"src/buggy_python_project/bounds.py","kind":"modified","parse_ok":false,"changed_line_ranges":[{"start_line":1,"end_line":1}],"parse_error":"invalid syntax at line 1"}
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":22,"event":"structure_update","path":"src/buggy_python_project/bounds.py","parse_ok":false,"added_symbol_ids":[],"removed_symbol_ids":[],"kept_last_good_symbols":true,"parse_error":"invalid syntax at line 1"}
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":23,"event":"file_changed","path":"src/buggy_python_project/bounds.py","kind":"modified","parse_ok":true,"changed_line_ranges":[{"start_line":1,"end_line":1}],"parse_error":null}
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":27,"event":"file_changed","path":"src/buggy_python_project/bounds.py","kind":"deleted","parse_ok":true,"changed_line_ranges":[{"start_line":1,"end_line":1}],"parse_error":null}
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":30,"event":"file_changed","path":"src/buggy_python_project/live_created.py","kind":"created","parse_ok":true,"changed_line_ranges":[{"start_line":1,"end_line":2}],"parse_error":null}
{"schema_version":"spectate-1.0","session_id":"911d4f03-6afd-4d07-bbaf-dd54b6ef7524","sequence":34,"event":"session_ended","reason":"stdin_closed_or_signal"}
```

The full records also contained exact source, unified hunks, old/new hashes, and symbol deltas. The
atomic save appeared as one stable `modified` version. No transient partial version was emitted.
Automated tests cover partial/truncate writes, CRLF, binary and invalid UTF-8 input, oversized and
many-file bounds, symlink and traversal escape, secret names, root loss/rename/permission errors,
and Electron framing, stdout, and child-lifecycle failures.

The real Electron app was then launched on macOS. The native dialog selected the throwaway folder,
the CLI child observed edits, and the rendered pixels were inspected for the
[banner](screenshots/live_spectate_banner_macos.png),
[source/diff panel](screenshots/live_spectate_source_diff_macos.png),
[parse-error retention state](screenshots/live_spectate_parse_error_macos.png), and
[stopped state](screenshots/live_spectate_stopped_macos.png). The app quit with no watcher child
remaining. This verifies the macOS dialog and lifecycle only; Linux and Windows desktop flows were
not run. The engine polls, so there is no platform-specific native file-event claim.

To run the observer directly:

```console
faultmesh spectate /absolute/path/to/python-project
```

To repeat the editor sequence against the deterministic playground copy, use the prepare-and-run workflow:

1. **Terminal 1:** Run `python scripts/spectate_demo_editor.py`. It prints a copy folder path and waits for Enter. Leave it waiting and do not press Enter yet.
2. Watch that printed copy folder, either way:
   - **Desktop app:** Run `./run-desktop.sh`, choose the printed copy folder, and start watching.
   - **Command line:** Open a second terminal (Terminal 1 must stay open and waiting) and run `faultmesh spectate <the printed copy path>`.
3. Go back to Terminal 1 and press Enter. The edits happen on the copy and events appear in the watcher.

To edit by hand instead, open the same printed copy folder in VS Code (not the repository's `examples/vscode_playground`) while the watcher runs on it.

## UI invariants

The integrated layout preserves explicit opt-in and Stop controls, ordered event processing, quiet
change banners, and stable map positions. It does not add model-written explanations, editor
attribution, fake test results, observed-edge claims, or silent bound failures.
