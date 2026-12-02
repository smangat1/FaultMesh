from __future__ import annotations

import hashlib
import json
import os
import queue
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from faultmesh.replay.store import ReplayStore
from faultmesh.replay.views import export_session, select_export_checkpoint
from faultmesh.spectate.models import EVENT_ADAPTER


@contextmanager
def running_watcher(
    root: Path, store_root: Path,
) -> Iterator[tuple[subprocess.Popen[str], queue.Queue[dict[str, Any]]]]:
    process = subprocess.Popen(
        [
            sys.executable, "-m", "faultmesh.cli.app", "spectate", str(root),
            "--store", str(store_root), "--poll-ms", "20", "--debounce-ms", "35",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    assert process.stdout is not None
    stdout = process.stdout
    events: queue.Queue[dict[str, Any]] = queue.Queue()

    def read_events() -> None:
        for line in stdout:
            events.put(json.loads(line))

    reader = threading.Thread(target=read_events, daemon=True)
    reader.start()
    try:
        yield process, events
    finally:
        if process.stdin is not None:
            process.stdin.close()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        reader.join(timeout=5)
        stdout.close()
        assert process.stderr is not None
        process.stderr.close()


def next_event(events: queue.Queue[dict[str, Any]], name: str) -> dict[str, Any]:
    deadline = time.monotonic() + 5
    seen = []
    while time.monotonic() < deadline:
        try:
            item = events.get(timeout=max(0, deadline - time.monotonic()))
        except queue.Empty:
            break
        EVENT_ADAPTER.validate_python(item)
        if item["event"] == name:
            return item
        seen.append(item["event"])
    raise AssertionError(f"Missing {name}. Observed: {seen}")


def test_process_records_mixed_language_changes_and_restarts(tmp_path: Path) -> None:
    root = tmp_path / "mixed"
    (root / "client").mkdir(parents=True)
    (root / "other").mkdir()
    store_root = root / "custom-watch-store"
    baseline = {
        "main.py": b"not parseable Python !\n",
        "client/main.ts": b"export const message = 'baseline';\r\n",
        "other/main.ts": b"export const message = 'independent';\n",
        "main.js": b"export default 1;\n",
        "config.json": b'{"active":true}\n',
        "README.md": "# 日本語\n".encode(),
        "Makefile": b"all:\n\t@echo done\n",
    }
    for path, data in baseline.items():
        (root / path).write_bytes(data)
    (root / ".env.local").write_bytes(b"private")
    (root / "node_modules").mkdir()
    (root / "node_modules" / "dep.js").write_bytes(b"dependency")
    (root / "binary.json").write_bytes(b"not\x00text")
    (root / "linked.js").symlink_to(root / "main.js")

    with running_watcher(root, store_root) as (process, events):
        started = next_event(events, "session_started")
        snapshot = next_event(events, "initial_snapshot")
        assert set(baseline) == {file["path"] for file in snapshot["files"]}
        assert started["ignore"]["python_only"] is False
        assert snapshot["structure"]["symbols"] == []
        session_id = started["replay_session_id"]

        source = root / "client/main.ts"
        first = "export const message = 'café 🙂';\r\n".encode()
        second = first.replace(b"\r\n", b"\n")
        before_write = datetime.now(UTC)
        temporary = source.with_suffix(".tmp")
        temporary.write_bytes(first)
        os.replace(temporary, source)
        one = next_event(events, "file_changed")
        assert next_event(events, "source")["text"].encode() == first
        diff = next_event(events, "diff")
        assert "baseline" in diff["text"] and "café 🙂" in diff["text"]

        source.write_bytes(second)
        two = next_event(events, "file_changed")
        assert next_event(events, "source")["text"].encode() == second
        line_ending_diff = next_event(events, "diff")
        assert line_ending_diff["hunks"]
        assert any(line.startswith("-") and line.endswith("\r")
                   for line in line_ending_diff["hunks"][0]["lines"])

        (root / "new").mkdir()
        empty = root / "new/EMPTY"
        empty.touch()
        created = next_event(events, "file_changed")
        assert next_event(events, "source")["text"] == ""
        renamed_path = root / "new/renamed.ts"
        source.rename(renamed_path)
        renamed = next_event(events, "file_changed")
        renamed_path.unlink()
        deleted = next_event(events, "file_changed")
        observed_changes = (one, two, created, renamed, deleted)
        assert [(change["kind"], change["path"]) for change in observed_changes] == [
            ("modified", "client/main.ts"),
            ("modified", "client/main.ts"),
            ("created", "new/EMPTY"),
            ("renamed", "new/renamed.ts"),
            ("deleted", "new/renamed.ts"),
        ]
        assert renamed["from_path"] == "client/main.ts"
        assert one["previous_sha256"] == hashlib.sha256(baseline["client/main.ts"]).hexdigest()
        assert one["new_sha256"] == two["previous_sha256"] == hashlib.sha256(first).hexdigest()
        assert two["new_sha256"] == deleted["previous_sha256"] == hashlib.sha256(second).hexdigest()
        assert deleted["new_sha256"] is None
        assert len({event["event_id"] for event in (one, two, created, renamed, deleted)}) == 5
        assert before_write <= datetime.fromisoformat(one["observed_at"]) <= datetime.now(UTC)

        unchanged = root / "config.json"
        unchanged.write_bytes(baseline["config.json"])
        (root / ".env.local").write_bytes(b"secret edit")
        (root / "node_modules" / "dep.js").unlink()
        time.sleep(0.2)
        assert process.stdin is not None
        process.stdin.close()
        assert process.wait(timeout=5) == 0
        while (remaining := events.get(timeout=5))["event"] != "session_ended":
            assert remaining["event"] != "file_changed"

    with running_watcher(root, store_root) as (process, events):
        restarted = next_event(events, "session_started")
        restarted_snapshot = next_event(events, "initial_snapshot")
        assert restarted["replay_session_id"] != session_id
        assert "new/EMPTY" in {item["path"] for item in restarted_snapshot["files"]}
        assert process.stdin is not None
        process.stdin.close()
        assert process.wait(timeout=5) == 0
        assert next_event(events, "session_ended")["reason"] == "stdin_closed_or_signal"

    with ReplayStore(store_root) as store:
        assert store.get_session(session_id).status == "stopped"
        assert store.validate() == []
        exported = export_session(store, session_id, include_python_symbols=True)
        assert not any(entry.changed_symbols for entry in exported.timeline)
        records = {record.id: record for record in exported.records}
        assert records[one["replay_record_id"]].captured_at == datetime.fromisoformat(
            one["observed_at"]
        )
        assert records[one["replay_record_id"]].attribution_status == "observed_checkpoint"
        first_checkpoint = select_export_checkpoint(
            exported, records[one["replay_record_id"]].sequence
        )
        assert {file.path: file.text.encode() for file in first_checkpoint.files} == {
            **baseline, "client/main.ts": first,
        }
        assert any(
            file.path == "new/renamed.ts" and file.renamed_from == "client/main.ts"
            for entry in exported.timeline for file in entry.changed_files
        )
        assert len({item.id for item in exported.manifests}) == 6
        assert store.get_content(one["new_sha256"]) == first
        assert store.get_content(two["new_sha256"]) == second


def test_interrupted_process_leaves_committed_history_readable(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    store_root = tmp_path / "store"
    source = root / "README"
    source.write_bytes(b"initial")
    with running_watcher(root, store_root) as (process, events):
        session = next_event(events, "session_started")
        next_event(events, "initial_snapshot")
        source.write_bytes(b"recorded before interruption")
        change = next_event(events, "file_changed")
        process.kill()
        assert process.wait(timeout=5) != 0

    source.write_bytes(b"written while stopped")
    with running_watcher(root, store_root) as (process, events):
        fresh = next_event(events, "session_started")
        snapshot = next_event(events, "initial_snapshot")
        assert fresh["replay_session_id"] != session["replay_session_id"]
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        assert snapshot["files"][0]["content_sha256"] == digest
        assert process.stdin is not None
        if os.name == "nt":
            process.stdin.close()
        else:
            process.terminate()
        assert process.wait(timeout=5) == 0
        next_event(events, "session_ended")

    with ReplayStore(store_root) as store:
        before = export_session(store, session["replay_session_id"])
        fresh_export = export_session(store, fresh["replay_session_id"])
        assert before.timeline[-1].record_id == change["replay_record_id"]
        assert select_export_checkpoint(before, 2).files[0].text == "recorded before interruption"
        assert select_export_checkpoint(fresh_export, 1).files[0].text == "written while stopped"
        assert not fresh_export.timeline[0].changed_files


def test_installed_decision_cli_interleaves_with_watcher_and_survives_restart(
    tmp_path: Path,
) -> None:
    from concurrent.futures import ThreadPoolExecutor

    cli = Path(sys.executable).with_name("faultmesh.exe" if os.name == "nt" else "faultmesh")
    command = [str(cli)] if cli.is_file() else [sys.executable, "-m", "faultmesh.cli.app"]
    root = tmp_path / "project"
    root.mkdir()
    for name in ("main.py", "main.js", "main.ts", "config.json", "README.md", "Makefile"):
        (root / name).write_text("before\n", encoding="utf-8")
    store_root = root / "recordings"
    with running_watcher(root, store_root) as (watcher, events):
        started = next_event(events, "session_started")
        first = next_event(events, "initial_snapshot")
        assert len(first["files"]) == 6
        session = started["replay_session_id"]

        def submit(number: int) -> dict[str, Any]:
            result = subprocess.run(
                [
                    *command, "log-decision", session, f"Review module {number}",
                    "--category", "plan", "--rationale", "Keep the change local",
                    "--alternative", "Leave unchanged", "--alternative", "Defer",
                    "--expected-outcome", "A smaller change",
                    "--request-id", f"request-{number}", "--store", str(store_root),
                ],
                capture_output=True, text=True, check=True, timeout=12,
            )
            return json.loads(result.stdout)

        baseline_decision = submit(0)
        (root / "decision-receipt.json").write_text(json.dumps(baseline_decision), encoding="utf-8")
        with ThreadPoolExecutor(max_workers=5) as pool:
            submissions = [pool.submit(submit, i) for i in (1, 2, 3, 3, 4)]
            (root / "main.ts").write_text("after café\r\n", encoding="utf-8")
            observed = next_event(events, "file_changed")
            assert observed["path"] == "main.ts"
            receipts = [item.result() for item in submissions]
        final_decision = submit(5)
        assert receipts[2] == receipts[3]
        assert baseline_decision["sequence"] < final_decision["sequence"]
        assert watcher.stdin is not None
        watcher.stdin.close()
        assert watcher.wait(timeout=5) == 0
        next_event(events, "session_ended")

    exported_path = tmp_path / "export.json"
    with running_watcher(root, store_root) as (_, events):
        assert next_event(events, "session_started")["replay_session_id"] != session
        next_event(events, "initial_snapshot")
        subprocess.run(
            [
                *command, "replay-export", session, "--store", str(store_root),
                "--out", str(exported_path),
            ],
            check=True, capture_output=True, timeout=12,
        )
    exported = json.loads(exported_path.read_text(encoding="utf-8"))
    timeline = exported["timeline"]
    assert [entry["sequence"] for entry in timeline] == list(range(1, 9))
    decisions = {entry["record_id"]: entry for entry in timeline if entry["decision"]}
    assert len(decisions) == 6
    for receipt in [baseline_decision, *receipts, final_decision]:
        entry = decisions[receipt["event_id"]]
        assert entry["provenance"] == receipt["provenance"] == "agent_stated"
        assert entry["captured_at"] == receipt["recorded_at"].replace("+00:00", "Z")
        assert entry["sequence"] == receipt["sequence"]
        assert entry["before_manifest_id"] is entry["after_manifest_id"] is None
        assert not entry["changed_files"] and not entry["test_evidence"]
        assert entry["decision"]["alternatives"] == ["Leave unchanged", "Defer"]
    checkpoint = next(
        entry for entry in timeline if entry["record_id"] == observed["replay_record_id"]
    )
    assert baseline_decision["sequence"] < checkpoint["sequence"] < final_decision["sequence"]
    assert checkpoint["decision"] is None
    assert checkpoint["provenance"] == "filesystem_observation"
    assert checkpoint["changed_files"][0]["after_sha256"] == observed["new_sha256"]
