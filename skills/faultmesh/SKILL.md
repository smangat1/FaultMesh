---
name: faultmesh
description: On explicit request, capture significant coding decisions alongside an identified FaultMesh filesystem recording.
---

# FaultMesh decision logging

When the user invokes `$faultmesh`, bind this coding task to one explicitly identified active recording. Use the supplied replay session ID, project root, and store (the FaultMesh default if the user used it). The watcher prints `replay_session_id` in its `session_started` event. If project, recording, or store selection is ambiguous, ask for explicit selection. A session list can confirm status for a supplied ID. It cannot establish which project the user meant.

If the user identifies the project and asks to start recording, use `faultmesh spectate PROJECT_ROOT` with `--store STORE` when using a custom store. Run it in a persistent terminal with stdin open or have the user start it in a separate terminal or FaultMesh Desktop. Use the ID it actually reports. Keep watcher output and any custom store outside the watched tree. If there is no confirmed binding, continue coding without submitting decisions.

## During the task

Log the initial implementation plan, important implementation or architectural choices, unexpected problems that change the approach, revised strategies, meaningful testing strategy, and completion with unresolved work. Combine related points for small tasks. Aim for 30–60 words per entry across the supplied fields. Use concise, shareable rationale and expected outcomes. Keep private reasoning, secrets, routine commands, terminal output, source code, and diffs out of decision entries.

```sh
faultmesh log-decision "$session_id" "Use the existing replay adapter" \
  --category implementation \
  --rationale "The adapter already preserves the replay evidence contract and can serve both callers." \
  --expected-outcome "The existing entry points continue to read the same recordings." \
  --request-id "$request_id"
```

Use `plan`, `implementation`, `revised-approach`, `testing`, or `completion`. Pass the same `--store` used by the watcher. Repeat `--alternative` for relevant alternatives. Optional fields can be omitted. Give each logical decision a fresh request ID and reuse it for retries of that decision. FaultMesh assigns timestamps, event identities, and ordering, and handles persistence and redaction.

Frame every entry as an agent-stated decision. Expected outcomes and completion summaries carry no proof of execution. Keep filesystem observation independent, and treat timestamp proximity as insufficient for attribution. Skip decision entries about watcher setup and logging commands. Use the CLI directly and keep logging out of recording hooks and separate logs.

If logging fails, correct a known reversible error or retry a transient failure once with the same request ID. Then continue the coding task and report any meaningful gaps briefly. If the binding becomes unavailable after resume or compaction, re-confirm it with the user before logging again.
