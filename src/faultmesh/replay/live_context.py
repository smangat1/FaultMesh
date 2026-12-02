"""On-demand bounded evidence for a live Codex thread, without inference or checkout reads."""

from __future__ import annotations

import json

from faultmesh.replay.claims import EvidenceSource, PacketLimits
from faultmesh.replay.models import CodexActivity, ReplayRecord
from faultmesh.replay.privacy import redact_history_text
from faultmesh.replay.store import ReplayStore, ReplayStoreError
from faultmesh.replay.views import changed_files

_CONTEXT_RECORDS = 24
_OBSERVED_FILES = 8
_ACTIVITY = "json_extract(record_json, '$.codex_activity')"
_THREAD = "json_extract(record_json, '$.codex_session_id')"


def live_context(
    store: ReplayStore,
    session_id: str,
    thread_id: str | None = None,
) -> dict[str, object]:
    """Select the latest objective plus bounded public context and independent file facts."""
    store.get_session(session_id)
    threads = store.codex_threads(session_id, limit=2)
    if thread_id is None:
        if len(threads) != 1:
            raise ReplayStoreError("select a Codex thread when the recording has zero or multiple")
        thread_id = threads[0]
    through = store.connection.execute(
        "SELECT COALESCE(MAX(sequence), 0) FROM records WHERE session_id = ?",
        (session_id,),
    ).fetchone()[0]
    where = f"session_id = ? AND {_THREAD} = ? AND sequence <= ?"

    def select(*, activities: tuple[CodexActivity, ...] = (), limit: int = 1) -> list[ReplayRecord]:
        kinds = ",".join("?" for _ in activities)
        filter_kinds = f"AND {_ACTIVITY} IN ({kinds})" if activities else ""
        rows = store.connection.execute(
            f"SELECT record_json FROM records WHERE {where} {filter_kinds} "
            "ORDER BY sequence DESC LIMIT ?",
            (session_id, thread_id, through, *activities, limit),
        )
        return [ReplayRecord.model_validate_json(row[0]) for row in rows]

    recent = select(
        activities=(
            CodexActivity.USER_PROMPT,
            CodexActivity.AGENT_MESSAGE,
            CodexActivity.PLAN,
            CodexActivity.TOOL_CALL,
            CodexActivity.TOOL_RESULT,
            CodexActivity.EDIT_PATCH,
            CodexActivity.ERROR,
        ),
        limit=_CONTEXT_RECORDS + 1,
    )
    if not recent:
        raise ReplayStoreError("no Codex activity for the selected recording and thread")
    objective = next(iter(select(activities=(CodexActivity.USER_PROMPT,))), None)
    latest_agent = next(
        iter(select(activities=(CodexActivity.PLAN, CodexActivity.AGENT_MESSAGE))), None
    )
    if latest_agent and objective and latest_agent.sequence < objective.sequence:
        latest_agent = None

    limits = PacketLimits()
    remaining = limits.max_total_source_chars

    def clip(text: str | None) -> tuple[str | None, bool]:
        nonlocal remaining
        if text is None:
            return None, False
        size = min(remaining, limits.max_source_chars)
        remaining -= min(size, len(text))
        return text[:size] or None, len(text) > size

    def source(record: ReplayRecord | None) -> dict[str, object] | None:
        if record is None:
            return None
        body = record.prompt_text or record.edit_patch
        if body is None and (record.tool_input is not None or record.tool_response is not None):
            if isinstance(record.tool_response, str) and record.tool_input is None:
                body = record.tool_response
            else:
                body = json.dumps(
                    {"input": record.tool_input, "result": record.tool_response},
                    ensure_ascii=False,
                )
        text, truncated = clip(body)
        evidence = EvidenceSource(
            id=f"record:{record.id}",
            kind="record",
            session_id=session_id,
            sequence=record.sequence,
            text=text,
            redacted=record.redaction_applied,
            truncated=record.truncated or truncated,
            derived_from="recorded_patch" if record.edit_patch else None,
        )
        return {
            **evidence.model_dump(mode="json"),
            "activity": record.codex_activity,
            "turn_id": record.turn_id,
            "provenance": record.provenance,
            "tool_name": record.tool_name,
            "gap": record.gap_reason,
        }

    current_objective = source(objective)
    current_agent = source(latest_agent)
    checkpoint_row = store.connection.execute(
        "SELECT record_json FROM records WHERE session_id = ? AND manifest_id IS NOT NULL "
        "AND sequence BETWEEN ? AND ? "
        "AND json_extract(record_json, '$.provenance') = 'filesystem_observation' "
        "ORDER BY sequence DESC LIMIT 1",
        (session_id, objective.sequence if objective else recent[-1].sequence, through),
    ).fetchone()
    observed: dict[str, object] | None = None
    if checkpoint_row:
        checkpoint = ReplayRecord.model_validate_json(checkpoint_row[0])
        paths = sorted(checkpoint.observed_paths or [])
        changes = changed_files(
            store,
            checkpoint.before_manifest_id,
            checkpoint.after_manifest_id,
            renames=checkpoint.observed_renames,
            observed_paths=paths[:_OBSERVED_FILES],
            max_diff_file_bytes=16 * 1024,
        )
        files = []
        for change in changes:
            diff_redacted = diff_truncated = False
            if change.unified_diff is not None:
                # Snapshot bytes are evidence. Apply transcript redaction to this text projection.
                redacted = redact_history_text(change.unified_diff, 16 * 1024)
                change.unified_diff, diff_truncated = clip(str(redacted.value))
                diff_redacted = bool(redacted.redaction_counts)
                diff_truncated |= redacted.truncated
            files.append(
                {
                    **change.model_dump(mode="json"),
                    "diff_redacted": diff_redacted,
                    "diff_truncated": diff_truncated,
                }
            )
        observed = {
            "record_id": checkpoint.id,
            "sequence": checkpoint.sequence,
            "provenance": checkpoint.provenance,
            "association": "independent_project_context",
            "paths_truncated": len(paths) > _OBSERVED_FILES,
            "files": files,
        }
    skip = {item.id for item in (objective, latest_agent) if item is not None}
    preceding = [source(item) for item in recent[:_CONTEXT_RECORDS] if item.id not in skip]
    return {
        "schema_version": "replay-live-context-1.0",
        "session_id": session_id,
        "codex_session_id": thread_id,
        "through_sequence": through,
        "objective": current_objective,
        "latest_public_agent_activity": current_agent,
        "observed_file_changes": observed,
        "recent_activity_newest_first": preceding,
        "preceding_records_omitted": len(recent) > _CONTEXT_RECORDS,
    }
