from __future__ import annotations

import hashlib
import json
import sqlite3
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from threading import Barrier
from typing import Any

import pytest

from faultmesh.replay import codex_live
from faultmesh.replay.capture import capture_snapshot, text_skip_reason
from faultmesh.replay.code_understanding import CodeSelection, code_evidence
from faultmesh.replay.codex_live import CodexFollower
from faultmesh.replay.live_review import live_file
from faultmesh.replay.models import AgentDecision, AttributionStatus, CaptureLimits, CodexActivity
from faultmesh.replay.store import ReplayStore, ReplayStoreError
from faultmesh.replay.views import export_session

THREAD = "00000000-0000-4000-8000-000000000007"
OTHER_THREAD = "00000000-0000-4000-8000-000000000008"
OBSERVED = datetime(2026, 12, 2, 6, tzinfo=UTC)
FIXTURE = Path(__file__).parents[1] / "fixtures/replay/codex_history/live_paginated.jsonl"


def _line(kind: str, **payload: Any) -> bytes:
    return json.dumps({"type": kind, "payload": payload}).encode() + b"\n"


def _event(event_type: str, **payload: Any) -> bytes:
    return _line("event_msg", type=event_type, **payload)


def _item(item_type: str, item_id: str, **payload: Any) -> bytes:
    return _event(
        "item_completed", thread_id=THREAD, item={"type": item_type, "id": item_id, **payload}
    )


def _prompt(identity: str, text: str = "Update both examples.") -> bytes:
    return _item("UserMessage", identity, content=[{"type": "text", "text": text}])


def _append(path: Path, data: bytes) -> None:
    with path.open("ab") as handle:
        handle.write(data)


@pytest.fixture
def source(tmp_path: Path) -> tuple[Path, Path, Path, list[bytes]]:
    project = tmp_path / "project"
    project.mkdir()
    (project / "sample.py").write_text("VALUE = 1\n", encoding="utf-8")
    (project / "sample.mjs").write_text("export const value = 1;\n", encoding="utf-8")
    rollout = tmp_path / "rollout.jsonl"
    fixture = FIXTURE.read_bytes().replace(b"/workspace/example", str(project).encode())
    return project, tmp_path / "store", rollout, fixture.splitlines(keepends=True)


def test_partial_line_restart_prompt_identity_and_export(
    source: tuple[Path, Path, Path, list[bytes]],
) -> None:
    project, database, rollout, lines = source
    rollout.write_bytes(b"".join(lines[:5]) + lines[5][:38])
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        follower = CodexFollower(store, session.id, THREAD, rollout)
        batch = follower.poll(lambda: OBSERVED)
        assert batch.committed == 2 and batch.partial_tail
        assert batch.next_offset == sum(map(len, lines[:5]))
        assert follower.poll().committed == 0

    plan = _item("Plan", "plan-new", text="Check Python and JavaScript")
    _append(
        rollout,
        lines[5][38:]
        + b"".join(lines[6:])
        + _event("task_started", turn_id="turn-resumed")
        + _prompt("prompt-second")
        + _prompt("prompt-second")
        + plan,
    )
    with ReplayStore(database, existing_only=True) as store:
        follower = CodexFollower(store, session.id, THREAD, rollout)
        assert follower.poll(lambda: OBSERVED).committed == 10
        assert not follower.poll().committed
        exported = export_session(store, session.id)
        assert [r.prompt_text for r in exported.records if r.prompt_text] == [
            "Update both examples.",
            "Update both examples.",
        ]
        first, second = [r for r in exported.records if r.prompt_text]
        assert first.id != second.id
        assert first.turn_id == "turn-first" and second.turn_id == "turn-resumed"
        assert first.source_sequence == 5 and first.source_offset == sum(map(len, lines[:5]))
        assert first.source_timestamp == datetime(2026, 12, 2, 5, 51, 40, 12000, tzinfo=UTC)
        assert second.source_timestamp is None and second.timestamp_inferred
        assert first.observed_at == second.observed_at == OBSERVED
        assert len(exported.records) == len(exported.timeline)
        spans = Counter(span.kind for span in exported.transcript_spans)
        assert spans == {"prompt": 2, "agent_message": 2, "command_output": 1}
        exported_json = exported.model_dump_json()
        for private in (
            "PRIVATE-PLACEHOLDER",
            "injected workspace",
            "developer instructions",
            "FAKE_FIXTURE_SECRET",
            "IGNORED_FILE_BYTES",
            "old mirrored",
        ):
            assert private not in exported_json
        assert "+VALUE = 2" in exported_json
        patch = next(r for r in exported.records if r.codex_activity == CodexActivity.EDIT_PATCH)
        assert patch.file_state == "unknown" and patch.manifest_id is None
        assert patch.attribution_status == AttributionStatus.UNKNOWN
        assert patch.gap_reason == "codex_patch_paths_excluded"
        recorded = live_file(store, session.id, patch.sequence, "sample.py")["patch"]
        assert isinstance(recorded, str)
        request = CodeSelection(
            source="store", recording=session.id, sequence=patch.sequence, path="sample.py",
            side="patch", sha256=hashlib.sha256(recorded.encode()).hexdigest(),
            start_line=3, start_column=2, end_line=3, end_column=11,
        )
        assert code_evidence(request, database)["selected"] == "VALUE = 2"
        assert [r.tool_use_id for r in exported.records if r.tool_use_id == "call-first"] == [
            "call-first",
            "call-first",
        ]


def test_rotation_truncation_and_unavailable_are_explicit(
    source: tuple[Path, Path, Path, list[bytes]],
) -> None:
    project, database, rollout, lines = source
    original = b"".join(lines)
    rollout.write_bytes(original)
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        follower = CodexFollower(store, session.id, THREAD, rollout)
        assert follower.poll().committed == 9
        initial = store.list_records(session.id)
        rollout.rename(rollout.with_suffix(".old"))
        assert follower.poll().unavailable
        assert not follower.poll().committed
        rollout.write_bytes(original + _prompt("prompt-after-rotate"))
        assert follower.poll().committed == 2
        assert store.list_records(session.id)[: len(initial)] == initial

        # Rewrite the same inode and grow beyond the cursor before the next poll.
        inode = rollout.stat().st_ino
        rollout.write_bytes(
            lines[0]
            + _prompt("prompt-after-truncate", "New prompt")
            + _line("world_state", state="x" * len(original) * 2)
        )
        assert rollout.stat().st_ino == inode
        with ReplayStore(database, existing_only=True) as restarted:
            follower = CodexFollower(restarted, session.id, THREAD, rollout)
            assert follower.poll().committed == 2
            assert follower.poll().committed == 0
            records = restarted.list_records(session.id)
            assert len({r.id for r in records}) == len(records)
            assert [r.prompt_text for r in records if r.prompt_text] == [
                "Update both examples.",
                "Update both examples.",
                "New prompt",
            ]
            assert [r.gap_reason for r in records if r.gap_reason][-4:] == [
                "codex_patch_paths_excluded",
                "codex_rollout_unavailable",
                "codex_rollout_rotated_or_truncated",
                "codex_rollout_rotated_or_truncated",
            ]


def test_malformed_oversized_and_unsupported_events_do_not_poison_cursor(
    source: tuple[Path, Path, Path, list[bytes]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, database, rollout, lines = source
    monkeypatch.setattr(codex_live, "MAX_LINE_BYTES", 1024)
    rollout.write_bytes(lines[0] + b"{bad}\n[]\n" + b"x" * 1120)
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        follower = CodexFollower(store, session.id, THREAD, rollout)
        assert follower.poll().committed == 4
        _append(
            rollout,
            _prompt("pretend-within-oversized")
            + _event("future_event", content="UNSUPPORTED-PRIVATE")
            + _item("AgentMessage", "bad-surrogate", content=[{"text": "\ud800"}])
            + _prompt("after-malformed", "Valid input"),
        )
        assert follower.poll().committed == 3
        records = store.list_records(session.id)
        assert [r.prompt_text for r in records if r.prompt_text] == ["Valid input"]
        assert [r.gap_reason for r in records if r.gap_reason] == [
            "malformed_codex_jsonl",
            "malformed_codex_jsonl",
            "codex_jsonl_line_exceeds_limit",
            "unsupported_codex_event",
            "malformed_codex_evidence",
        ]
        assert not follower.poll().committed


def test_rollback_includes_cursor_and_records(
    source: tuple[Path, Path, Path, list[bytes]],
) -> None:
    project, database, rollout, lines = source
    rollout.write_bytes(lines[0] + _prompt("first"))
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        follower = CodexFollower(store, session.id, THREAD, rollout)
        assert follower.poll().committed == 2
        previous = store.list_records(session.id)
        cursor = store.get_codex_cursor(session.id, THREAD)
        _append(rollout, _prompt("new"))
        store.connection.execute(
            "CREATE TEMP TRIGGER fail_cursor BEFORE UPDATE ON ingestion_cursors "
            "BEGIN SELECT RAISE(ABORT, 'interruption'); END"
        )
        with pytest.raises(sqlite3.IntegrityError, match="interruption"):
            follower.poll()
        assert store.list_records(session.id) == previous
        assert store.get_codex_cursor(session.id, THREAD) == cursor
    with ReplayStore(database, existing_only=True) as restarted:
        follower = CodexFollower(restarted, session.id, THREAD, rollout)
        assert follower.poll().committed == 1
        assert restarted.list_records(session.id)[: len(previous)] == previous
        assert not follower.poll().committed


def test_concurrent_followers_files_and_decisions_have_one_commit_order(
    source: tuple[Path, Path, Path, list[bytes]],
) -> None:
    project, database, rollout, lines = source
    rollout.write_bytes(b"".join(lines))
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        original_manifest = store.list_records(session.id)[0].manifest_id
        assert original_manifest is not None
    (project / "sample.py").write_text("VALUE = 2\n", encoding="utf-8")
    snapshot = capture_snapshot(project, session.limits)
    barrier = Barrier(4)

    def writer(kind: str) -> None:
        with ReplayStore(database, existing_only=True) as store:
            barrier.wait(timeout=5)
            if kind == "codex":
                follower = CodexFollower(store, session.id, THREAD, rollout)
                while follower.poll().has_more:
                    pass
            elif kind == "decision":
                store.log_decision(
                    session.id,
                    AgentDecision(objective="Keep modules independent"),
                    request_id="same-decision",
                )
            else:
                store.add_observed_checkpoint(
                    session.id,
                    base_manifest_id=original_manifest,
                    files=snapshot.payloads,
                    removed_paths=[],
                    skipped=[],
                    partial=False,
                    observed_at=OBSERVED,
                    renames={},
                    observed_paths=["sample.py"],
                )

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(writer, ("codex", "files", "decision", "codex")))
    with ReplayStore(database) as store:
        exported = export_session(store, session.id)
        assert len(exported.records) == len(exported.timeline) == 12
        assert [r.sequence for r in exported.records] == list(range(1, 13))
        assert Counter(r.provenance for r in exported.records) == {
            "codex_rollout": 9,
            "agent_stated": 1,
            "filesystem_observation": 1,
            "selected_root_snapshot": 1,
        }
        assert len({r.id for r in exported.records}) == 12
        assert sum(bool(r.prompt_text) for r in exported.records) == 1
        changes = next(e.changed_files for e in exported.timeline if e.changed_files)
        assert [c.path for c in changes] == ["sample.py"]


def test_binding_and_version_errors_preserve_recording(
    source: tuple[Path, Path, Path, list[bytes]],
    tmp_path: Path,
) -> None:
    project, database, rollout, lines = source
    rollout.write_bytes(lines[0])
    other_rollout = rollout.with_name("other.jsonl")
    other_rollout.write_bytes(lines[0].replace(THREAD.encode(), OTHER_THREAD.encode()))
    unrelated = tmp_path / "unrelated"
    unrelated.mkdir()
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        other_session = store.create_session(project, codex_version="watcher")
        unrelated_session = store.create_session(unrelated, codex_version="watcher")
        with pytest.raises(ReplayStoreError, match="selected Codex thread UUID"):
            CodexFollower(store, session.id, THREAD, other_rollout).poll()
        with pytest.raises(ReplayStoreError, match="project does not match"):
            CodexFollower(store, unrelated_session.id, THREAD, rollout).poll()
        bad = rollout.with_name("future.jsonl")
        bad.write_bytes(lines[0].replace(b"0.171.0-alpha.13.2", b"1.0.0"))
        with pytest.raises(ReplayStoreError, match="unsupported live Codex rollout version"):
            CodexFollower(store, session.id, THREAD, bad).poll()
        assert CodexFollower(store, session.id, THREAD, rollout).poll().committed == 1
        with pytest.raises(ReplayStoreError, match="already bound"):
            CodexFollower(store, other_session.id, THREAD, rollout).poll()
        assert CodexFollower(store, session.id, OTHER_THREAD, other_rollout).poll().committed
        with pytest.raises(ReplayStoreError, match="already bound"):
            CodexFollower(store, other_session.id, OTHER_THREAD, other_rollout).poll()
        assert len(store.list_records(unrelated_session.id)) == 1


def test_resume_interrupt_and_bound_storage(
    source: tuple[Path, Path, Path, list[bytes]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, database, rollout, lines = source
    rollout.write_bytes(lines[0] + lines[1] + _prompt("before-crash"))
    monkeypatch.setattr("faultmesh.replay.store.CODEX_ACTIVITY_MAX_BYTES", 5400)
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher", limits=CaptureLimits())
        assert CodexFollower(store, session.id, THREAD, rollout).poll().committed == 3
    _append(
        rollout,
        _event("task_started", turn_id="resumed")
        + _prompt("post-restart")
        + _event("turn_aborted", turn_id="resumed", reason="interrupted")
        + _prompt("too-late"),
    )
    with ReplayStore(database, existing_only=True) as store:
        follower = CodexFollower(store, session.id, THREAD, rollout)
        result = follower.poll()
        assert result.exhausted
        records = store.list_records(session.id)
        assert any(r.gap_reason == "previous_codex_turn_has_no_terminal_record" for r in records)
        assert records[-1].gap_reason == "codex_activity_storage_limit"
        assert not follower.poll().committed


def test_idle_restarts_read_only_header_and_new_lines(
    source: tuple[Path, Path, Path, list[bytes]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, database, rollout, lines = source
    rollout.write_bytes(lines[0] + _line("world_state", state="discard") * 150)
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        follower = CodexFollower(store, session.id, THREAD, rollout)
        while follower.poll().has_more:
            pass
        watched = []
        decode = codex_live._decode

        def counted(raw: bytes) -> dict[str, object] | None:
            watched.append(raw)
            return decode(raw)

        monkeypatch.setattr(codex_live, "_decode", counted)
        assert not follower.poll().committed
        assert not watched
        _append(rollout, _prompt("increment"))
        restarted = CodexFollower(store, session.id, THREAD, rollout)
        assert restarted.poll().committed == 1
        assert len(watched) == 2  # Metadata validation and one newly appended line.
    assert text_skip_reason(b'{"schema_version":"replay-codex-ingestion-1.0"}\n') is not None


def test_exact_filename_lookup_ignores_other_sessions(
    source: tuple[Path, Path, Path, list[bytes]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, database, rollout, lines = source
    home = tmp_path / "codex"
    history = home / "sessions" / "2026" / "12" / "02"
    history.mkdir(parents=True)
    monkeypatch.setenv("CODEX_HOME", str(home))
    selected = history / f"rollout-2026-12-02T00-00-00-{THREAD}.jsonl"
    selected.write_bytes(lines[0])
    (history / f"rollout-2026-12-02T00-00-00-{OTHER_THREAD}.jsonl").write_bytes(b"not read")
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        follower = CodexFollower(store, session.id, THREAD, None)
        assert follower.path == selected
        assert follower.poll().committed == 1
        (history / f"rollout-2026-12-02T00-01-00-{THREAD}.jsonl").write_bytes(lines[0])
        with pytest.raises(ReplayStoreError, match="could not select one"):
            CodexFollower(store, session.id, THREAD, None)
        rollout.write_bytes(lines[0])
        assert not CodexFollower(store, session.id, THREAD, selected).poll().committed


def test_schema_v3_preserves_existing_capture_cursor_and_export(
    source: tuple[Path, Path, Path, list[bytes]],
) -> None:
    project, database, rollout, lines = source
    rollout.write_bytes(lines[0])
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        baseline = store.list_records(session.id)
        store.set_cursor(
            session.id,
            "legacy.jsonl",
            generation=7,
            inode=2,
            device=1,
            offset=108,
            last_source_sequence=5,
        )
        with store.connection:
            store.connection.execute("DROP INDEX IF EXISTS codex_cursor_session_id")
            store.connection.execute("DROP INDEX codex_cursor_source_name")
            store.connection.execute("ALTER TABLE ingestion_cursors DROP COLUMN state_json")
            store.connection.execute("UPDATE schema_metadata SET version = 3")
    with ReplayStore(database, existing_only=True) as store:
        cursor = store.get_cursor(session.id, "legacy.jsonl")
        assert cursor is not None
        assert (cursor["generation"], cursor["offset"], cursor["last_source_sequence"]) == (
            7,
            108,
            5,
        )
        assert export_session(store, session.id).records == baseline
        assert CodexFollower(store, session.id, THREAD, rollout).poll().committed == 1


def test_concurrent_source_rewrite_retries_before_publishing(
    source: tuple[Path, Path, Path, list[bytes]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, database, rollout, lines = source
    rollout.write_bytes(lines[0])
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        follower = CodexFollower(store, session.id, THREAD, rollout)
        assert follower.poll().committed == 1
        _append(rollout, _prompt("old"))
        observe = follower._observe_line

        def rewrite(*args: Any) -> Any:
            result = observe(*args)
            rollout.write_bytes(lines[0] + _prompt("new"))
            return result

        monkeypatch.setattr(follower, "_observe_line", rewrite)
        assert follower.poll().has_more
        assert not any(r.prompt_text for r in store.list_records(session.id))
        monkeypatch.setattr(follower, "_observe_line", observe)
        assert follower.poll().committed == 1
        prompts = [r for r in store.list_records(session.id) if r.prompt_text]
        assert [r.source_item_id for r in prompts] == ["new"]


def test_project_observer_discovers_two_threads_and_keeps_wrong_project_out(
    source: tuple[Path, Path, Path, list[bytes]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project, database, _, lines = source
    home = tmp_path / "codex"
    sessions = home / "sessions"
    sessions.mkdir(parents=True)
    monkeypatch.setenv("CODEX_HOME", str(home))
    monkeypatch.delenv("CODEX_SQLITE_HOME", raising=False)
    foreign = tmp_path / "foreign"
    foreign.mkdir()
    other = "00000000-0000-4000-8000-000000000009"
    catalog_rows = []
    for thread, cwd in ((THREAD, project), (OTHER_THREAD, project), (other, foreign)):
        path = sessions / f"rollout-test-{thread}.jsonl"
        metadata = lines[0].replace(THREAD.encode(), thread.encode())
        metadata = metadata.replace(str(project).encode(), str(cwd).encode())
        prompt = _prompt(f"prompt-{thread}", f"Objective {thread}").replace(
            b'"thread_id": "' + THREAD.encode() + b'"',
            b'"thread_id": "' + thread.encode() + b'"',
        )
        path.write_bytes(metadata + prompt)
        catalog_rows.append((thread, str(path), str(cwd.resolve()), 0, 2**50))
    with sqlite3.connect(home / "state_5.sqlite") as connection:
        connection.execute("CREATE TABLE threads(id, rollout_path, cwd, archived, updated_at_ms)")
        connection.executemany("INSERT INTO threads VALUES (?, ?, ?, ?, ?)", catalog_rows)
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="faultmesh-live")
        observer = codex_live.ProjectCodexObserver(store, session.id, project.resolve())
        observer.tick(0.0)
        assert store.find_codex_watch(project.resolve()) == session.id
        assert set(store.codex_threads(session.id, limit=5)) == {THREAD, OTHER_THREAD}
        initial = store.list_records(session.id)
        assert {r.prompt_text for r in initial if r.prompt_text} == {
            f"Objective {THREAD}",
            f"Objective {OTHER_THREAD}",
        }
        store.stop_session(session.id)
        store.resume_watch(session.id, project.resolve(), capture_snapshot(project, session.limits))
        resumed = codex_live.ProjectCodexObserver(store, session.id, project.resolve())
        resumed.tick(0.0)
        page = store.records_after(session.id, initial[-1].sequence, limit=1)
        assert len(page) == 1
        assert page[0].gap_reason == "filesystem_observation_interrupted"
        assert not any(
            r.codex_session_id
            for r in store.records_after(
                session.id,
                initial[-1].sequence,
                limit=10,
            )
        )


def test_live_context_keeps_telemetry_and_independent_diffs_separate(
    source: tuple[Path, Path, Path, list[bytes]],
) -> None:
    from faultmesh.replay.live_context import live_context

    project, database, rollout, lines = source
    rollout.write_bytes(
        b"".join(lines)
        + _line(
            "token_usage_record",
            response_id="response-1",
            turn_id="turn-first",
            usage={"input_tokens": 25, "cached_input_tokens": 20, "reasoning_output_tokens": 4},
            turn_token_usage={"input_tokens": 50, "output_tokens": 8, "total_tokens": 58},
        thread_token_usage={"input_tokens": 100, "output_tokens": 20},
        )
        + _item(
            "CommandExecution",
            "test-failure",
            command=["node", "test.mjs"],
            aggregated_output="assertion failed",
            status="completed",
            exit_code="1",
        )
    )
    with ReplayStore(database) as store:
        session = store.create_session(project, codex_version="watcher")
        CodexFollower(store, session.id, THREAD, rollout).poll()
        baseline = store.list_records(session.id)[0].manifest_id
        assert baseline
        (project / "sample.py").write_text("VALUE = 2\n")
        snapshot = capture_snapshot(project, session.limits)
        store.add_observed_checkpoint(
            session.id,
            base_manifest_id=baseline,
            files=snapshot.payloads,
            removed_paths=[],
            skipped=[],
            partial=False,
            observed_at=OBSERVED,
            renames={},
            observed_paths=["sample.py"],
        )
        context = live_context(store, session.id)
        assert context["codex_session_id"] == THREAD
        as_json = json.dumps(context)
        assert "Update both examples." in as_json and "assertion failed" in as_json
        assert "independent_project_context" in as_json and "-VALUE = 1" in as_json
        assert "PRIVATE-PLACEHOLDER" not in as_json and "cached_input_tokens" not in as_json
        usage = next(
            r
            for r in store.list_records(session.id)
            if r.codex_activity == CodexActivity.TOKEN_USAGE
        )
        assert usage.tool_response == {
            "usage": {"input_tokens": 25, "cached_input_tokens": 20},
            "turn_token_usage": {"input_tokens": 50, "output_tokens": 8, "total_tokens": 58},
            "thread_token_usage": {"input_tokens": 100, "output_tokens": 20},
        }
        assert usage.turn_id == "turn-first"


def test_snapshot_excludes_native_rollouts_and_codex_private_directory(tmp_path: Path) -> None:
    project = tmp_path / "project"
    (project / ".codex").mkdir(parents=True)
    (project / ".codex" / "state.json").write_text("private state")
    (project / f"rollout-test-{THREAD}.jsonl").write_text("unfiltered transcript")
    (project / "source.mjs").write_text("export const version = 1;")
    snapshot = capture_snapshot(project, CaptureLimits())
    assert [file.path for file in snapshot.manifest.files] == ["source.mjs"]
