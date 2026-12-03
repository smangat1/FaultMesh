"""Incremental live review projections over committed replay evidence."""

from __future__ import annotations

from typing import Literal

from faultmesh.replay.history_reconstruction import parse_recorded_patch
from faultmesh.replay.models import ChangedFileView, ReplayRecord
from faultmesh.replay.store import ReplayStore
from faultmesh.replay.views import changed_files

_MAX_EDITOR_FILE_BYTES = 1024 * 1024


def live_prompt_anchors(
    store: ReplayStore, session_id: str, after: int,
) -> list[dict[str, object]]:
    ends = {
        (record.codex_session_id, record.turn_id): {
            "sequence": record.sequence, "status": record.codex_activity,
            "time": record.source_timestamp.isoformat() if record.source_timestamp else None,
        }
        for record in store.recent_codex_turn_ends(session_id, after + 1, limit=320)
        if record.turn_id
    }
    return [
        {
            "id": record.id, "sequence": record.sequence, "thread": record.codex_session_id,
            "turn": record.turn_id, "text": (record.prompt_text or "")[:512],
            "time": record.source_timestamp.isoformat() if record.source_timestamp else None,
            "ended": (
                ends.get((record.codex_session_id, record.turn_id)) if record.turn_id else None
            ),
        }
        for record in store.recent_codex_prompts(session_id, after + 1, limit=160)
    ]


def live_changes(
    store: ReplayStore, record: ReplayRecord, *, line_counts: bool = False,
) -> list[ChangedFileView]:
    if record.before_manifest_id and record.after_manifest_id:
        return changed_files(
            store, record.before_manifest_id, record.after_manifest_id,
            observed_paths=record.observed_paths, renames=record.observed_renames,
            max_diff_file_bytes=0, line_counts=line_counts,
        )
    changes = []
    for operation in parse_recorded_patch(record.edit_patch or "", git_prefixes=False):
        change: Literal["added", "modified", "deleted"] = "modified"
        if operation.kind == "add":
            change = "added"
        elif operation.kind == "delete":
            change = "deleted"
        changes.append(ChangedFileView(
            path=operation.move_to or operation.path, change=change,
            renamed_from=operation.path if operation.move_to else None,
            file_state="unknown", derived_from="recorded_patch",
        ))
    return changes


def recorded_file_patch(record: ReplayRecord, path: str, *, git_prefixes: bool) -> str | None:
    operations = parse_recorded_patch(record.edit_patch or "", git_prefixes=git_prefixes)
    operation = next((op for op in operations if path in (op.path, op.move_to)), None)
    return operation.patch if operation and operation.patch else None


def live_file(store: ReplayStore, session_id: str, sequence: int, path: str) -> dict[str, object]:
    record = store.get_record(session_id, sequence)
    change = next((item for item in live_changes(store, record) if item.path == path), None)
    if change is None:
        raise KeyError("file is not part of this checkpoint")

    def text_for(digest: str | None, manifest_id: str | None) -> str | None:
        if digest is None or manifest_id is None:
            return None
        manifest = store.get_manifest(manifest_id)
        file = next((file for file in manifest.files if file.content_sha256 == digest), None)
        if file is None or file.size > _MAX_EDITOR_FILE_BYTES:
            return None
        return store.get_content(digest).decode("utf-8")

    before_digest = change.before_sha256
    if change.renamed_from and record.before_manifest_id:
        manifest = store.get_manifest(record.before_manifest_id)
        previous = next((f for f in manifest.files if f.path == change.renamed_from), None)
        before_digest = previous.content_sha256 if previous else None
    before = text_for(before_digest, record.before_manifest_id)
    after = text_for(change.after_sha256, record.after_manifest_id)
    if change.change == "added" and after is not None and not change.renamed_from:
        before = ""
    if change.change == "deleted" and before is not None:
        after = ""
    patch = recorded_file_patch(record, path, git_prefixes=False)
    deleting = change.change == "deleted"
    return {
        "before": before, "after": after, "source": before if deleting else after,
        "sourceLabel": "Recorded source before change" if deleting else "Recorded source",
        "patch": patch, "changedAt": sequence, "renamedFrom": change.renamed_from,
        "sourceVerified": before is not None or after is not None,
    }
