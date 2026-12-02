import json
from pathlib import Path

from typer.testing import CliRunner

from faultmesh.cli.app import app
from faultmesh.replay.live_review import live_changes, live_file
from faultmesh.replay.store import ReplayStore
from faultmesh.spectate.engine import SpectateEngine, default_limits


def test_live_file_uses_checkpoint_and_follow_drains_stopped_recording(tmp_path: Path) -> None:
    project = tmp_path / "project"
    (project / "a").mkdir(parents=True)
    (project / "b").mkdir()
    changed = project / "a/scale.py"
    changed.write_text("return one\n")
    (project / "b/scale.py").write_text("other directory\n")
    store_root = tmp_path / "store"
    events: list[dict[str, object]] = []
    with ReplayStore(store_root) as store:
        engine = SpectateEngine(
            project, store=store, sink=events.append, review_only=True,
            limits=default_limits().model_copy(update={"debounce_ms": 0}),
        )
        engine.start()
        changed.write_text("return two\n")
        engine.poll_once()
        engine.stop()
        changed.write_text("the checkout moved on\n")
        record = store.get_record(engine.session_id, 2)
        assert [item.path for item in live_changes(store, record)] == ["a/scale.py"]
        evidence = live_file(store, engine.session_id, 2, "a/scale.py")
        assert evidence["before"] == "return one\n"
        assert evidence["after"] == "return two\n"
        assert [event["event"] for event in events] == [
            "session_started", "initial_snapshot", "session_ended",
        ]
        patch_record = record.model_copy(update={
            "before_manifest_id": None, "after_manifest_id": None,
            "edit_patch": "*** update: a/scale.py\n@@ -1 +1 @@\n-before\n+after\n",
        })
        patch = live_changes(store, patch_record)
        assert patch[0].path == "a/scale.py"
        assert patch[0].file_state == "unknown"

    result = CliRunner().invoke(app, [
        "replay-records", engine.session_id, "--after", "1", "--follow", "--limit", "1",
        "--store", str(store_root),
    ])
    assert result.exit_code == 0
    page = json.loads(result.stdout)
    assert [row["sequence"] for row in page["records"]] == [2]
    assert page["changes"]["2"][0]["path"] == "a/scale.py"
    assert page["changes"]["2"][0]["lines_added"] == 1
    assert page["changes"]["2"][0]["lines_removed"] == 1

    earlier = CliRunner().invoke(app, [
        "replay-records", "--before", "3", "--limit", "1", "--store", str(store_root),
        "--", engine.session_id,
    ])
    assert earlier.exit_code == 0
    earlier_page = json.loads(earlier.stdout)
    assert earlier_page["after"] == 1
    assert earlier_page["records"] == page["records"]
    assert earlier_page["changes"] == page["changes"]

    saved = CliRunner().invoke(app, ["replay-sessions", "--saved-live", "--store", str(store_root)])
    assert saved.exit_code == 0
    [recording] = json.loads(saved.stdout)
    assert recording["id"] == engine.session_id
    assert recording["project"] == "project"


def test_backward_pages_do_not_overlap_or_include_later_writes(tmp_path: Path) -> None:
    project = tmp_path / "code"
    project.mkdir()
    (project / "main").write_text("source")
    with ReplayStore(tmp_path / "store") as store:
        session = store.create_session(project, codex_version="faultmesh-live")
        records = [store.capture_checkpoint(session.id) for _ in range(35)]
        boundary = records[-1].sequence
        store.capture_checkpoint(session.id)
        recovered = []
        while page := store.records_before(session.id, boundary, limit=12):
            recovered[0:0] = page
            boundary = page[0].sequence
        assert [row.id for row in recovered if row.sequence >= records[0].sequence] == [
            row.id for row in records[:-1]
        ]
