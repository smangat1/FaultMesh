from __future__ import annotations

from pathlib import Path

import pytest
from typer.testing import CliRunner

from faultmesh.cli.app import app
from faultmesh.replay.models import AgentDecision
from faultmesh.replay.store import ReplayStore, ReplayStoreError
from faultmesh.replay.views import export_session


def test_decision_redaction_retry_and_closed_recording(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    store_path = tmp_path / "store"
    with ReplayStore(store_path) as store:
        session = store.create_session(root, codex_version="test", raw_logging=True)
        decision = AgentDecision(
            objective="Use the existing adapter",
            rationale="token=private-token-value",
        )
        with pytest.raises(ReplayStoreError, match="invalid recording ID"):
            store.log_decision("../another-session", decision)
        with pytest.raises(ReplayStoreError, match="recording not found"):
            store.log_decision("unknown-session", decision)
        record = store.log_decision(session.id, decision, request_id="request-1")
        assert record.redaction_applied and record.decision is not None
        assert "private-token-value" not in record.model_dump_json()
        assert "[redacted:" in (record.decision.rationale or "")
        assert record.attribution_status == "not_applicable"
        assert record.manifest_id is None
        with pytest.raises(ReplayStoreError, match="different decision"):
            store.log_decision(session.id, AgentDecision(objective="Defer"), request_id="request-1")
        store.stop_session(session.id)

    with ReplayStore(store_path, existing_only=True) as store:
        assert store.log_decision(session.id, decision, request_id="request-1") == record
        with pytest.raises(ReplayStoreError, match="stopped"):
            store.log_decision(session.id, decision)
        assert len(store.list_records(session.id)) == 2
        assert store.validate() == []


def test_decision_validation_and_missing_store_do_not_persist_input(tmp_path: Path) -> None:
    runner = CliRunner()
    missing = tmp_path / "missing"
    invalid = runner.invoke(
        app, ["log-decision", "session", "secret123" * 200, "--store", str(missing)]
    )
    assert invalid.exit_code == 2
    assert "1024 UTF-8 bytes" in invalid.output
    assert "secret123" not in invalid.output
    absent = runner.invoke(app, ["log-decision", "session", "Plan", "--store", str(missing)])
    assert absent.exit_code == 2
    assert "store not found" in absent.output
    assert not missing.exists()


def test_rollback_and_checkpoint_baseline(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    path = root / "README"
    path.write_text("before", encoding="utf-8")
    with ReplayStore(tmp_path / "store") as store:
        session = store.create_session(root, codex_version="test")
        store.connection.execute(
            "CREATE TRIGGER reject_decision BEFORE INSERT ON records "
            "WHEN json_extract(NEW.record_json, '$.record_type') = 'decision' "
            "BEGIN SELECT RAISE(ABORT, 'test interrupt'); END"
        )
        with pytest.raises(ReplayStoreError):
            store.log_decision(session.id, AgentDecision(objective="Plan"), request_id="step")
        assert len(store.list_records(session.id)) == 1
        store.connection.execute("DROP TRIGGER reject_decision")
        assert store.log_decision(
            session.id, AgentDecision(objective="Plan"), request_id="step"
        ).sequence == 2
        path.write_text("after", encoding="utf-8")
        assert store.capture_checkpoint(session.id).sequence == 3
        exported = export_session(store, session.id)
        assert exported.timeline[-1].changed_files[0].change == "modified"
