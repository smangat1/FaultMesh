"""Append-only SQLite metadata and content-addressed replay bytes."""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import os
import re
import sqlite3
from collections.abc import Collection, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import cast
from uuid import uuid4

from pydantic import ValidationError

from faultmesh.replay.capture import (
    CapturedSnapshot,
    capture_snapshot,
    file_skip_reason,
    root_identity,
    text_skip_reason,
)
from faultmesh.replay.models import (
    CODEX_ROLLOUT_PROVENANCE,
    MAX_DECISION_FIELD_BYTES,
    AgentDecision,
    AgentRecordKind,
    AttributionStatus,
    CapturedFile,
    CaptureEnvelope,
    CaptureFilePayload,
    CaptureLimits,
    Completeness,
    RecordKind,
    ReplayRecord,
    ReplaySession,
    SessionStatus,
    SkippedPath,
    SnapshotManifest,
    StructuredTestEvidence,
    TestAssociation,
)
from faultmesh.replay.privacy import redact_history_text, redact_value
from faultmesh.structure.index import index_python_bytes

STORE_SCHEMA_VERSION = 5
CODEX_CURSOR_PREFIX = "codex-live:"
CODEX_ACTIVITY_MAX_BYTES = 32 * 1024 * 1024


class ReplayStoreError(RuntimeError):
    """A replay store is corrupt, incompatible, or violates its contract."""


@dataclass(frozen=True)
class CodexCursor:
    device: int
    inode: int
    offset: int = 0
    generation: int = 0
    anchor: str = ""
    turn_id: str | None = None
    discarding_line: bool = False
    unavailable: bool = False
    outage: int = 0
    stored_bytes: int = 0
    exhausted: bool = False


def default_replay_root() -> Path:
    return Path.home() / ".faultmesh" / "replay"


def _now() -> datetime:
    return datetime.now(UTC)


def _canonical_json(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def _manifest_id(
    files: list[CapturedFile], partial: bool, skipped_json: Sequence[object]
) -> str:
    value = {
        "files": [item.model_dump(mode="json") for item in files],
        "partial": partial,
        "skipped": skipped_json,
    }
    return f"manifest:{hashlib.sha256(_canonical_json(value).encode()).hexdigest()}"


class ReplayStore:
    def __init__(
        self, root: Path | str, *, index_python: bool = False, existing_only: bool = False,
    ) -> None:
        self.index_python = index_python
        self.root = Path(root).expanduser().resolve()
        self.objects = self.root / "objects"
        self.path = self.root / "replay.sqlite3"
        if existing_only:
            if not self.path.is_file():
                raise ReplayStoreError("recording store not found; check --store")
            self.connection = sqlite3.connect(f"{self.path.as_uri()}?mode=rw", uri=True)
        else:
            self.root.mkdir(parents=True, exist_ok=True)
            self.objects.mkdir(exist_ok=True)
            self.connection = sqlite3.connect(self.path)
        self.connection.row_factory = sqlite3.Row
        try:
            self.connection.execute("PRAGMA foreign_keys = ON")
            self.connection.execute("PRAGMA journal_mode = WAL")
            self.connection.execute("PRAGMA synchronous = FULL")
            self._open_schema()
            if not existing_only:
                with self.connection:
                    self.connection.execute("BEGIN IMMEDIATE")
                    self._cleanup_temporary_objects()
        except Exception:
            self.connection.close()
            raise

    def __enter__(self) -> ReplayStore:
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()

    def close(self) -> None:
        self.connection.close()

    def _open_schema(self) -> None:
        tables = {
            str(row["name"])
            for row in self.connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        expected = {
            "schema_metadata",
            "sessions",
            "records",
            "manifests",
            "manifest_files",
            "structures",
            "test_evidence",
            "ingestion_cursors",
            "history_prompt_indexes",
        }
        if not tables:
            self._create_schema()
            return
        version_row = self.connection.execute("SELECT version FROM schema_metadata").fetchone()
        version = int(version_row["version"]) if version_row is not None else None
        phase_one_expected = expected - {"test_evidence", "history_prompt_indexes"}
        phase_two_expected = expected - {"history_prompt_indexes"}
        phase_one_layouts = {
            frozenset(phase_one_expected),
            frozenset(expected - {"test_evidence"}),
        }
        if (
            (frozenset(tables) in phase_one_layouts and version == 1)
            or (tables == phase_two_expected and version == 2)
            or (tables == expected and version in {3, 4})
        ):
            self._migrate_to_v5()
            return
        if tables != expected:
            raise ReplayStoreError("replay store schema is unsupported; choose a fresh store root")
        if version_row is None or int(version_row["version"]) != STORE_SCHEMA_VERSION:
            raise ReplayStoreError("replay store version is unsupported; choose a fresh store root")

    def _migrate_to_v5(self) -> None:
        try:
            self.connection.execute("BEGIN IMMEDIATE")
            version = self.connection.execute("SELECT version FROM schema_metadata").fetchone()[0]
            if version == 1:
                self._create_test_evidence_table()
            self._create_history_prompt_indexes_table()
            columns = self.connection.execute("PRAGMA table_info(ingestion_cursors)")
            if not any(row["name"] == "state_json" for row in columns):
                self.connection.execute("ALTER TABLE ingestion_cursors ADD COLUMN state_json TEXT")
            self.connection.execute("DROP INDEX IF EXISTS codex_cursor_session_id")
            self._create_codex_cursor_indexes()
            self.connection.execute(
                "UPDATE schema_metadata SET version = ?", (STORE_SCHEMA_VERSION,)
            )
            self.connection.commit()
        except Exception:
            self.connection.rollback()
            raise

    def _create_test_evidence_table(self) -> None:
        self.connection.execute(
            "CREATE TABLE test_evidence ("
            "id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) "
            "ON DELETE CASCADE, observed_at TEXT NOT NULL, associated_manifest_id TEXT "
            "REFERENCES manifests(id), record_json TEXT NOT NULL)"
        )

    def _create_history_prompt_indexes_table(self) -> None:
        self.connection.execute(
            "CREATE TABLE IF NOT EXISTS history_prompt_indexes ("
            "source_file_sha256 TEXT PRIMARY KEY, session_id TEXT NOT NULL, "
            "cached_at TEXT NOT NULL, payload_json TEXT NOT NULL)"
        )

    def _create_codex_cursor_indexes(self) -> None:
        self.connection.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS codex_cursor_source_name "
            "ON ingestion_cursors (source_name) "
            "WHERE state_json IS NOT NULL AND source_name GLOB 'codex-live:*'"
        )

    def _create_schema(self) -> None:
        try:
            self.connection.execute("BEGIN IMMEDIATE")
            self.connection.execute("CREATE TABLE schema_metadata (version INTEGER NOT NULL)")
            self.connection.execute(
                "CREATE TABLE sessions ("
                "id TEXT PRIMARY KEY, created_at TEXT NOT NULL, stopped_at TEXT, "
                "status TEXT NOT NULL, project_root TEXT NOT NULL, "
                "project_root_sha256 TEXT NOT NULL, codex_version TEXT NOT NULL, "
                "raw_logging INTEGER NOT NULL, limits_json TEXT NOT NULL, "
                "record_json TEXT NOT NULL)"
            )
            self.connection.execute(
                "CREATE TABLE manifests ("
                "id TEXT PRIMARY KEY, created_at TEXT NOT NULL, partial INTEGER NOT NULL, "
                "manifest_json TEXT NOT NULL)"
            )
            self.connection.execute(
                "CREATE TABLE manifest_files ("
                "manifest_id TEXT NOT NULL REFERENCES manifests(id), path TEXT NOT NULL, "
                "content_sha256 TEXT NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, "
                "parse_ok INTEGER NOT NULL, parse_error TEXT, "
                "PRIMARY KEY (manifest_id, path))"
            )
            self.connection.execute(
                "CREATE TABLE records ("
                "session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, "
                "sequence INTEGER NOT NULL, id TEXT NOT NULL, source_identity TEXT NOT NULL, "
                "source_offset INTEGER NOT NULL, source_sequence INTEGER, "
                "captured_at TEXT NOT NULL, "
                "manifest_id TEXT REFERENCES manifests(id), record_json TEXT NOT NULL, "
                "PRIMARY KEY (session_id, sequence), UNIQUE (session_id, id), "
                "UNIQUE (session_id, source_identity, source_offset))"
            )
            self.connection.execute(
                "CREATE TABLE structures ("
                "session_id TEXT NOT NULL, record_sequence INTEGER NOT NULL, path TEXT NOT NULL, "
                "current_content_sha256 TEXT NOT NULL, verified_content_sha256 TEXT, "
                "stale INTEGER NOT NULL, file_json TEXT NOT NULL, symbols_json TEXT NOT NULL, "
                "PRIMARY KEY (session_id, record_sequence, path), "
                "FOREIGN KEY (session_id, record_sequence) "
                "REFERENCES records(session_id, sequence) ON DELETE CASCADE)"
            )
            self.connection.execute(
                "CREATE TABLE ingestion_cursors ("
                "session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, "
                "source_name TEXT NOT NULL, generation INTEGER NOT NULL, device INTEGER NOT NULL, "
                "inode INTEGER NOT NULL, offset INTEGER NOT NULL, last_source_sequence INTEGER, "
                "state_json TEXT, "
                "PRIMARY KEY (session_id, source_name))"
            )
            self._create_test_evidence_table()
            self._create_history_prompt_indexes_table()
            self._create_codex_cursor_indexes()
            self.connection.execute(
                "INSERT INTO schema_metadata VALUES (?)", (STORE_SCHEMA_VERSION,)
            )
            self.connection.commit()
        except Exception:
            self.connection.rollback()
            raise

    def _session_row(self, session_id: str) -> sqlite3.Row:
        row = self.connection.execute(
            "SELECT * FROM sessions WHERE id = ?", (session_id,)
        ).fetchone()
        if row is None:
            raise KeyError(f"unknown replay session: {session_id}")
        return cast(sqlite3.Row, row)

    def get_session(self, session_id: str) -> ReplaySession:
        row = self._session_row(session_id)
        return ReplaySession.model_validate_json(row["record_json"])

    def get_project_root(self, session_id: str) -> Path:
        return Path(str(self._session_row(session_id)["project_root"]))

    def list_sessions(self) -> list[ReplaySession]:
        rows = self.connection.execute(
            "SELECT record_json FROM sessions ORDER BY created_at, id"
        ).fetchall()
        return [ReplaySession.model_validate_json(row["record_json"]) for row in rows]

    def saved_live_reviews(self) -> list[dict[str, str]]:
        rows = self.connection.execute(
            "SELECT id, project_root, created_at FROM sessions "
            "WHERE codex_version = 'faultmesh-live' AND status = 'stopped' "
            "ORDER BY created_at DESC, id LIMIT 50"
        ).fetchall()
        return [
            {"id": row["id"], "project": Path(row["project_root"]).name or "Project",
             "createdAt": row["created_at"]}
            for row in rows
        ]

    def get_history_prompt_index(self, source_file_sha256: str) -> str | None:
        row = self.connection.execute(
            "SELECT payload_json FROM history_prompt_indexes WHERE source_file_sha256 = ?",
            (source_file_sha256,),
        ).fetchone()
        return str(row["payload_json"]) if row is not None else None

    def cache_history_prompt_index(
        self,
        source_file_sha256: str,
        session_id: str,
        payload_json: str,
    ) -> None:
        with self.connection:
            self.connection.execute(
                "INSERT INTO history_prompt_indexes VALUES (?, ?, ?, ?) "
                "ON CONFLICT(source_file_sha256) DO UPDATE SET "
                "session_id = excluded.session_id, cached_at = excluded.cached_at, "
                "payload_json = excluded.payload_json",
                (source_file_sha256, session_id, _now().isoformat(), payload_json),
            )

    def create_session(
        self,
        project_root: Path | str,
        *,
        codex_version: str,
        limits: CaptureLimits | None = None,
        raw_logging: bool = False,
        session_id: str | None = None,
        initial_snapshot: CapturedSnapshot | None = None,
        observed_at: datetime | None = None,
    ) -> ReplaySession:
        root = Path(project_root).resolve(strict=True)
        if not root.is_dir():
            raise ReplayStoreError("selected replay root must be a directory")
        active_limits = limits or CaptureLimits()
        snapshot = initial_snapshot or capture_snapshot(root, active_limits)
        created_at = observed_at or _now()
        identity = session_id or f"replay-{uuid4().hex[:16]}"
        session = ReplaySession(
            id=identity,
            created_at=created_at,
            status=SessionStatus.ACTIVE,
            project_root_sha256=root_identity(root),
            codex_version=codex_version,
            raw_logging=raw_logging,
            limits=active_limits,
        )
        try:
            with self.connection:
                self.connection.execute(
                    "INSERT INTO sessions VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        identity,
                        created_at.isoformat(),
                        SessionStatus.ACTIVE.value,
                        str(root),
                        session.project_root_sha256,
                        codex_version,
                        int(raw_logging),
                        active_limits.model_dump_json(),
                        session.model_dump_json(),
                    ),
                )
            envelope = self._snapshot_envelope(session, snapshot, RecordKind.INITIAL_SNAPSHOT)
            if observed_at is not None:
                envelope = envelope.model_copy(update={"captured_at": observed_at})
            self.add_envelope(
                envelope,
                source_identity=f"session:{identity}:initial",
                source_offset=0,
                provenance="selected_root_snapshot",
            )
        except Exception:
            with self.connection:
                self.connection.execute("DELETE FROM sessions WHERE id = ?", (identity,))
            raise
        return session

    @staticmethod
    def _snapshot_envelope(
        session: ReplaySession, snapshot: CapturedSnapshot, kind: RecordKind
    ) -> CaptureEnvelope:
        return CaptureEnvelope(
            record_id=f"record-{uuid4().hex}",
            record_type=kind,
            captured_at=_now(),
            project_root_sha256=session.project_root_sha256,
            codex_version=session.codex_version,
            session_id=session.id,
            files=snapshot.payloads,
            skipped=snapshot.manifest.skipped,
            partial=snapshot.manifest.partial,
        )

    def stop_session(self, session_id: str) -> ReplaySession:
        session = self.get_session(session_id)
        if session.status == SessionStatus.STOPPED:
            return session
        stopped = session.model_copy(update={"status": SessionStatus.STOPPED, "stopped_at": _now()})
        with self.connection:
            self.connection.execute(
                "UPDATE sessions SET stopped_at = ?, status = ?, record_json = ? WHERE id = ?",
                (
                    stopped.stopped_at.isoformat() if stopped.stopped_at else None,
                    stopped.status.value,
                    stopped.model_dump_json(),
                    session_id,
                ),
            )
        return stopped

    def resume_watch(
        self, session_id: str, root: Path, snapshot: CapturedSnapshot,
    ) -> ReplayRecord:
        """Start a fresh filesystem baseline while retaining the Codex cursors."""
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            session = self.get_session(session_id)
            if (
                session.codex_version != "faultmesh-live"
                or self.get_project_root(session_id) != root
            ):
                raise ReplayStoreError("recording does not belong to this project watcher")
            reopened = session.model_copy(
                update={"status": SessionStatus.ACTIVE, "stopped_at": None}
            )
            self.connection.execute(
                "UPDATE sessions SET stopped_at = NULL, status = ?, record_json = ? WHERE id = ?",
                (reopened.status.value, reopened.model_dump_json(), session_id),
            )
        try:
            self.append_gap(
                session_id, source_identity=f"watch-resume:{uuid4().hex}", source_offset=0,
                reason="filesystem_observation_interrupted", provenance="filesystem_observation",
            )
            envelope = self._snapshot_envelope(reopened, snapshot, RecordKind.INITIAL_SNAPSHOT)
            return self.add_envelope(
                envelope, source_identity=f"watch-resume:{envelope.record_id}", source_offset=0,
                provenance="watcher_restart_snapshot",
            )
        except Exception:
            self.stop_session(session_id)
            raise

    def find_codex_watch(self, root: Path) -> str | None:
        row = self.connection.execute(
            "SELECT id FROM sessions WHERE project_root = ? AND codex_version = 'faultmesh-live' "
            "AND EXISTS (SELECT 1 FROM ingestion_cursors WHERE session_id = sessions.id "
            "AND state_json IS NOT NULL AND source_name GLOB 'codex-live:*') "
            "ORDER BY created_at DESC, id DESC LIMIT 1", (str(root),),
        ).fetchone()
        return str(row["id"]) if row is not None else None

    def capture_checkpoint(
        self, session_id: str, *, provenance: str = "manual_checkpoint"
    ) -> ReplayRecord:
        session = self.get_session(session_id)
        snapshot = capture_snapshot(self.get_project_root(session_id), session.limits)
        envelope = self._snapshot_envelope(session, snapshot, RecordKind.CHECKPOINT)
        return self.add_envelope(
            envelope,
            source_identity=f"checkpoint:{envelope.record_id}",
            source_offset=0,
            provenance=provenance,
        )

    def _object_path(self, digest: str) -> Path:
        return self.objects / digest[:2] / digest

    def _object_bytes_used(self) -> int:
        return sum(
            path.stat().st_size
            for directory in self.objects.iterdir()
            if directory.is_dir() and not directory.is_symlink()
            for path in directory.iterdir()
            if path.is_file() and not path.name.startswith(".")
        )

    def _cleanup_temporary_objects(self) -> None:
        for directory in self.objects.iterdir():
            if not directory.is_dir() or directory.is_symlink():
                continue
            for path in directory.iterdir():
                if path.is_file() and path.name.startswith(".") and path.name.endswith(".tmp"):
                    path.unlink()

    def _write_object(self, digest: str, data: bytes) -> None:
        path = self._object_path(digest)
        if path.exists():
            existing = path.read_bytes()
            if hashlib.sha256(existing).hexdigest() != digest or existing != data:
                raise ReplayStoreError(f"content object is corrupt: {digest}")
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
        descriptor = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            view = memoryview(data)
            while view:
                written = os.write(descriptor, view)
                view = view[written:]
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def _decode_payloads(
        self, envelope: CaptureEnvelope, limits: CaptureLimits
    ) -> tuple[list[CapturedFile], dict[str, bytes]]:
        files: list[CapturedFile] = []
        contents: dict[str, bytes] = {}
        new_bytes = 0
        new_hashes: set[str] = set()
        if len(envelope.files) > limits.max_files:
            raise ReplayStoreError("capture payload exceeds file count limit")
        for payload in envelope.files:
            if (reason := file_skip_reason(payload.path)) is not None:
                raise ReplayStoreError(f"capture payload contains an excluded path: {reason}")
            try:
                data = base64.b64decode(payload.content_base64, validate=True)
            except ValueError as exc:
                raise ReplayStoreError("capture payload contains invalid base64") from exc
            digest = hashlib.sha256(data).hexdigest()
            if digest != payload.content_sha256 or len(data) != payload.size:
                raise ReplayStoreError("capture payload hash or size mismatch")
            if payload.size > limits.max_file_bytes:
                raise ReplayStoreError("capture payload exceeds per-file limit")
            if payload.path in contents:
                raise ReplayStoreError("capture payload contains a duplicate path")
            if (reason := text_skip_reason(data)) is not None:
                raise ReplayStoreError(f"capture payload is not bounded UTF-8 text: {reason}")
            files.append(
                CapturedFile(
                    path=payload.path,
                    content_sha256=digest,
                    size=len(data),
                    mtime_ns=payload.mtime_ns,
                )
            )
            contents[payload.path] = data
            if digest not in new_hashes and not self._object_path(digest).exists():
                new_hashes.add(digest)
                new_bytes += len(data)
        if sum(len(value) for value in contents.values()) > limits.max_snapshot_bytes:
            raise ReplayStoreError("capture payload exceeds snapshot limit")
        if new_bytes and self._object_bytes_used() + new_bytes > limits.max_store_bytes:
            raise ReplayStoreError("capture payload exceeds selected store byte limit")
        return sorted(files, key=lambda item: item.path), contents

    def add_observed_checkpoint(
        self,
        session_id: str,
        *,
        base_manifest_id: str,
        files: list[CaptureFilePayload],
        removed_paths: Collection[str],
        skipped: list[SkippedPath],
        partial: bool,
        observed_at: datetime,
        renames: Mapping[str, str],
        observed_paths: list[str],
    ) -> ReplayRecord:
        """Commit settled changes and carry unchanged file references into the next snapshot."""
        session = self.get_session(session_id)
        envelope = CaptureEnvelope(
            record_id=f"record-{uuid4().hex}",
            record_type=RecordKind.CHECKPOINT,
            captured_at=observed_at,
            project_root_sha256=session.project_root_sha256,
            codex_version=session.codex_version,
            session_id=session_id,
            files=files,
            skipped=skipped,
            partial=partial,
        )
        return self._add_envelope(
            envelope,
            source_identity=f"observation:{envelope.record_id}",
            source_offset=0,
            provenance="filesystem_observation",
            observation_base=base_manifest_id,
            removed_paths=removed_paths,
            renames=renames,
            observed_paths=observed_paths,
        )

    def log_decision(
        self, session_id: str, decision: AgentDecision, *, request_id: str | None = None
    ) -> ReplayRecord:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", session_id):
            raise ReplayStoreError("invalid recording ID; use replay_session_id from the watcher")
        if request_id is not None and not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", request_id):
            raise ReplayStoreError(
                "request ID must be 1–128 letters, digits, hyphens or underscores"
            )
        try:
            session = self.get_session(session_id)
        except KeyError:
            raise ReplayStoreError(
                "recording not found; check the session ID and --store"
            ) from None

        # Apply history redaction even for sessions configured for raw tool transcripts.
        limit = min(session.limits.max_text_field_bytes, MAX_DECISION_FIELD_BYTES)
        redacted = truncated = False

        def clean(text: str) -> str:
            nonlocal redacted, truncated
            result = redact_history_text(text, limit)
            redacted |= bool(result.redaction_counts)
            truncated |= result.truncated
            return cast(str, result.value)

        safe_decision = AgentDecision(
            category=decision.category,
            objective=clean(decision.objective),
            rationale=clean(decision.rationale) if decision.rationale is not None else None,
            alternatives=[clean(value) for value in decision.alternatives],
            expected_outcome=(
                clean(decision.expected_outcome) if decision.expected_outcome is not None else None
            ),
        )
        record_id = f"record-{uuid4().hex}"
        key = record_id if request_id is None else hashlib.sha256(request_id.encode()).hexdigest()
        source_identity = f"decision:{key}"
        try:
            with self.connection:
                self.connection.execute("BEGIN IMMEDIATE")
                existing = self.connection.execute(
                    "SELECT record_json FROM records WHERE session_id = ? "
                    "AND source_identity = ? AND source_offset = 0",
                    (session_id, source_identity),
                ).fetchone()
                if existing is not None:
                    record = ReplayRecord.model_validate_json(existing["record_json"])
                    if record.decision != safe_decision:
                        raise ReplayStoreError(
                            "request ID is already used for a different decision"
                        )
                    return record
                if self.get_session(session_id).status != SessionStatus.ACTIVE:
                    raise ReplayStoreError("replay session is stopped")
                record = ReplayRecord(
                    id=record_id,
                    session_id=session_id,
                    sequence=self._next_sequence(session_id),
                    source_identity=source_identity,
                    source_offset=0,
                    record_type=AgentRecordKind.DECISION,
                    captured_at=_now(),
                    provenance="agent_stated",
                    completeness=Completeness.PARTIAL if truncated else Completeness.COMPLETE,
                    attribution_status=AttributionStatus.NOT_APPLICABLE,
                    decision=safe_decision,
                    truncated=truncated,
                    redaction_applied=redacted,
                )
                self._insert_record(record)
                return record
        except sqlite3.IntegrityError as exc:
            raise ReplayStoreError(
                "decision transaction failed; retry with the same request ID"
            ) from exc

    def add_envelope(
        self,
        envelope: CaptureEnvelope,
        *,
        source_identity: str,
        source_offset: int,
        provenance: str,
    ) -> ReplayRecord:
        return self._add_envelope(
            envelope, source_identity=source_identity,
            source_offset=source_offset, provenance=provenance,
        )

    def _add_envelope(
        self,
        envelope: CaptureEnvelope,
        *,
        source_identity: str,
        source_offset: int,
        provenance: str,
        observation_base: str | None = None,
        removed_paths: Collection[str] = (),
        renames: Mapping[str, str] | None = None,
        observed_paths: list[str] | None = None,
    ) -> ReplayRecord:
        existing = self.connection.execute(
            "SELECT record_json FROM records "
            "WHERE session_id = ? AND source_identity = ? AND source_offset = ?",
            (envelope.session_id, source_identity, source_offset),
        ).fetchone()
        if existing is not None:
            return ReplayRecord.model_validate_json(existing["record_json"])
        session = self.get_session(envelope.session_id)
        if session.status != SessionStatus.ACTIVE:
            raise ReplayStoreError("replay session is stopped")
        if envelope.project_root_sha256 != session.project_root_sha256:
            raise ReplayStoreError("capture root does not match the selected session root")
        if envelope.codex_version != session.codex_version:
            raise ReplayStoreError("capture Codex version does not match the selected adapter")
        clean_input: object | None = envelope.raw_tool_input
        clean_response: object | None = envelope.raw_tool_response
        redacted = envelope.redaction_applied
        truncated = envelope.truncated
        if not session.raw_logging:
            clean_input, input_redacted, input_truncated = redact_value(
                clean_input, session.limits.max_text_field_bytes
            )
            clean_response, response_redacted, response_truncated = redact_value(
                clean_response, session.limits.max_text_field_bytes
            )
            redacted = redacted or input_redacted or response_redacted
            truncated = truncated or input_truncated or response_truncated

        try:
            self.connection.execute("BEGIN IMMEDIATE")
            duplicate = self.connection.execute(
                "SELECT record_json FROM records "
                "WHERE session_id = ? AND source_identity = ? AND source_offset = ?",
                (envelope.session_id, source_identity, source_offset),
            ).fetchone()
            if duplicate is not None:
                self.connection.rollback()
                return ReplayRecord.model_validate_json(duplicate["record_json"])
            if self.get_session(envelope.session_id).status != SessionStatus.ACTIVE:
                raise ReplayStoreError("replay session is stopped")
            files, contents = self._decode_payloads(envelope, session.limits)
            if observation_base is not None:
                latest = self.connection.execute(
                    "SELECT manifest_id FROM records WHERE session_id = ? "
                    "AND manifest_id IS NOT NULL "
                    "ORDER BY sequence DESC LIMIT 1",
                    (session.id,),
                ).fetchone()
                if latest is None or latest["manifest_id"] != observation_base:
                    raise ReplayStoreError("observation snapshot base changed")
                previous_files = self.get_manifest(observation_base).files
                previous_paths = {item.path for item in previous_files}
                removed = set(removed_paths)
                if renames and any(
                    new not in contents or new in previous_paths
                    or old not in previous_paths or old not in removed
                    for new, old in renames.items()
                ):
                    raise ReplayStoreError("invalid observation rename")
                replaced = set(contents) | removed
                if observed_paths is not None and not set(observed_paths) <= replaced:
                    raise ReplayStoreError("observation paths do not match snapshot changes")
                files.extend(item for item in previous_files if item.path not in replaced)
                files.sort(key=lambda item: item.path)
                if len(files) > session.limits.max_files:
                    raise ReplayStoreError("observation exceeds file count limit")
                if sum(item.size for item in files) > session.limits.max_snapshot_bytes:
                    raise ReplayStoreError("observation exceeds snapshot byte limit")
            manifest: SnapshotManifest | None = None
            if envelope.record_type not in {RecordKind.GAP, RecordKind.UNSUPPORTED}:
                skipped_json = [item.model_dump(mode="json") for item in envelope.skipped]
                manifest = SnapshotManifest(
                    id=_manifest_id(files, envelope.partial, skipped_json),
                    files=files,
                    skipped=envelope.skipped,
                    partial=envelope.partial,
                )
                written: set[str] = set()
                for item in files:
                    if item.path in contents and item.content_sha256 not in written:
                        self._write_object(item.content_sha256, contents[item.path])
                        written.add(item.content_sha256)
                self._insert_manifest(manifest)
            sequence = self._next_sequence(envelope.session_id)
            before_manifest_id: str | None = None
            after_manifest_id: str | None = None
            attribution = AttributionStatus.UNKNOWN
            if envelope.record_type == RecordKind.INITIAL_SNAPSHOT:
                after_manifest_id = manifest.id if manifest else None
                attribution = AttributionStatus.NOT_APPLICABLE
            elif envelope.record_type == RecordKind.PRE_TOOL:
                before_manifest_id = manifest.id if manifest else None
                attribution = AttributionStatus.UNKNOWN
            elif envelope.record_type == RecordKind.POST_TOOL:
                after_manifest_id = manifest.id if manifest else None
                pre = self.connection.execute(
                    "SELECT record_json FROM records WHERE session_id = ? "
                    "AND json_extract(record_json, '$.codex_session_id') IS NULL "
                    "ORDER BY sequence DESC",
                    (envelope.session_id,),
                ).fetchall()
                for row in pre:
                    candidate = ReplayRecord.model_validate_json(row["record_json"])
                    if (
                        candidate.record_type == RecordKind.PRE_TOOL
                        and candidate.tool_use_id == envelope.tool_use_id
                    ):
                        before_manifest_id = candidate.before_manifest_id
                        attribution = AttributionStatus.TOOL_BOUNDARY
                        break
            elif envelope.record_type == RecordKind.CHECKPOINT:
                before_manifest_id = observation_base
                if observation_base is None:
                    previous = self.connection.execute(
                        "SELECT manifest_id FROM records WHERE session_id = ? "
                        "AND json_extract(record_json, '$.record_type') != 'decision' "
                        "AND json_extract(record_json, '$.codex_session_id') IS NULL "
                        "ORDER BY sequence DESC LIMIT 1",
                        (session.id,),
                    ).fetchone()
                    before_manifest_id = previous["manifest_id"] if previous is not None else None
                after_manifest_id = manifest.id if manifest else None
                attribution = AttributionStatus.OBSERVED_CHECKPOINT
            completeness = Completeness.COMPLETE
            if envelope.record_type == RecordKind.GAP:
                completeness = Completeness.MISSING
            elif envelope.record_type == RecordKind.UNSUPPORTED:
                completeness = Completeness.UNSUPPORTED
            elif envelope.partial or truncated:
                completeness = Completeness.PARTIAL
            record = ReplayRecord(
                id=envelope.record_id,
                session_id=envelope.session_id,
                sequence=sequence,
                source_identity=source_identity,
                source_offset=source_offset,
                source_sequence=envelope.source_sequence,
                record_type=envelope.record_type,
                captured_at=envelope.captured_at,
                source_timestamp=envelope.source_timestamp,
                provenance=provenance,
                completeness=completeness,
                attribution_status=attribution,
                turn_id=envelope.turn_id,
                tool_use_id=envelope.tool_use_id,
                tool_name=envelope.tool_name,
                checkpoint_id=manifest.id if manifest else None,
                manifest_id=manifest.id if manifest else None,
                before_manifest_id=before_manifest_id,
                after_manifest_id=after_manifest_id,
                partial=envelope.partial,
                truncated=truncated,
                redaction_applied=redacted,
                tool_input=clean_input,
                tool_response=clean_response,
                gap_reason=envelope.gap_reason,
                observed_renames=dict(renames or {}),
                observed_paths=observed_paths,
            )
            self._insert_record(record)
            if manifest is not None and self.index_python and observation_base is None:
                self._insert_structures(record, manifest, contents)
            self.connection.commit()
            return record
        except sqlite3.IntegrityError as exc:
            self.connection.rollback()
            raise ReplayStoreError(
                "capture record identity already exists with different source"
            ) from exc
        except Exception:
            self.connection.rollback()
            raise

    def _next_sequence(self, session_id: str) -> int:
        row = self.connection.execute(
            "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM records WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        return int(row["next"])

    def _insert_record(self, record: ReplayRecord) -> None:
        self.connection.execute(
            "INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                record.session_id,
                record.sequence,
                record.id,
                record.source_identity,
                record.source_offset,
                record.source_sequence,
                record.captured_at.isoformat(),
                record.manifest_id,
                record.model_dump_json(),
            ),
        )

    def _insert_manifest(self, manifest: SnapshotManifest) -> None:
        existing = self.connection.execute(
            "SELECT manifest_json FROM manifests WHERE id = ?", (manifest.id,)
        ).fetchone()
        if existing is not None:
            try:
                stored = SnapshotManifest.model_validate_json(existing["manifest_json"])
            except ValidationError as exc:
                raise ReplayStoreError("stored manifest is corrupt") from exc
            if stored != manifest:
                raise ReplayStoreError("manifest identity collision")
            return
        self.connection.execute(
            "INSERT INTO manifests VALUES (?, ?, ?, ?)",
            (manifest.id, _now().isoformat(), int(manifest.partial), manifest.model_dump_json()),
        )
        self.connection.executemany(
            "INSERT INTO manifest_files VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
                (
                    manifest.id,
                    item.path,
                    item.content_sha256,
                    item.size,
                    item.mtime_ns,
                    int(item.parse_ok is True),
                    item.parse_error,
                )
                for item in manifest.files
            ],
        )

    def _insert_structures(
        self, record: ReplayRecord, manifest: SnapshotManifest, contents: dict[str, bytes]
    ) -> None:
        for item in manifest.files:
            if Path(item.path).suffix.lower() != ".py":
                continue
            data = contents[item.path]
            file_node, symbols, parse_error = index_python_bytes(item.path, data)
            stale = parse_error is not None
            verified_hash: str | None = item.content_sha256 if not stale else None
            file_json = file_node.model_dump_json()
            symbols_json = json.dumps(
                [symbol.model_dump(mode="json") for symbol in symbols], sort_keys=True
            )
            if stale:
                previous = self.connection.execute(
                    "SELECT file_json, symbols_json, verified_content_sha256 FROM structures "
                    "WHERE session_id = ? AND path = ? AND stale = 0 "
                    "ORDER BY record_sequence DESC LIMIT 1",
                    (record.session_id, item.path),
                ).fetchone()
                if previous is not None:
                    file_json = str(previous["file_json"])
                    symbols_json = str(previous["symbols_json"])
                    verified_hash = str(previous["verified_content_sha256"])
            self.connection.execute(
                "INSERT INTO structures VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    record.session_id,
                    record.sequence,
                    item.path,
                    item.content_sha256,
                    verified_hash,
                    int(stale),
                    file_json,
                    symbols_json,
                ),
            )

    def append_gap(
        self,
        session_id: str,
        *,
        source_identity: str,
        source_offset: int,
        reason: str,
        provenance: str,
        unsupported: bool = False,
        source_sequence: int | None = None,
    ) -> ReplayRecord:
        session = self.get_session(session_id)
        envelope = CaptureEnvelope(
            record_id=f"record-{uuid4().hex}",
            record_type=RecordKind.UNSUPPORTED if unsupported else RecordKind.GAP,
            source_sequence=source_sequence,
            captured_at=_now(),
            project_root_sha256=session.project_root_sha256,
            codex_version=session.codex_version,
            session_id=session_id,
            gap_reason=reason,
            partial=True,
        )
        return self.add_envelope(
            envelope,
            source_identity=source_identity,
            source_offset=source_offset,
            provenance=provenance,
        )

    def list_records(self, session_id: str) -> list[ReplayRecord]:
        self._session_row(session_id)
        rows = self.connection.execute(
            "SELECT record_json FROM records WHERE session_id = ? ORDER BY sequence",
            (session_id,),
        ).fetchall()
        return [ReplayRecord.model_validate_json(row["record_json"]) for row in rows]

    def records_after(
        self, session_id: str, after_sequence: int, *, limit: int,
    ) -> list[ReplayRecord]:
        self._session_row(session_id)
        rows = self.connection.execute(
            "SELECT record_json FROM records WHERE session_id = ? AND sequence > ? "
            "ORDER BY sequence LIMIT ?", (session_id, after_sequence, limit),
        )
        return [ReplayRecord.model_validate_json(row[0]) for row in rows]

    def records_before(
        self, session_id: str, before_sequence: int, *, limit: int,
    ) -> list[ReplayRecord]:
        self._session_row(session_id)
        rows = self.connection.execute(
            "SELECT record_json FROM records WHERE session_id = ? AND sequence < ? "
            "ORDER BY sequence DESC LIMIT ?", (session_id, before_sequence, limit),
        ).fetchall()
        return [ReplayRecord.model_validate_json(row[0]) for row in reversed(rows)]

    def recent_codex_prompts(
        self, session_id: str, before_sequence: int, *, limit: int,
    ) -> list[ReplayRecord]:
        rows = self.connection.execute(
            "SELECT record_json FROM records WHERE session_id = ? AND sequence < ? "
            "AND json_extract(record_json, '$.codex_activity') = 'user_prompt' "
            "ORDER BY sequence DESC LIMIT ?", (session_id, before_sequence, limit),
        ).fetchall()
        return [ReplayRecord.model_validate_json(row[0]) for row in reversed(rows)]

    def recent_codex_turn_ends(
        self, session_id: str, before_sequence: int, *, limit: int,
    ) -> list[ReplayRecord]:
        rows = self.connection.execute(
            "SELECT record_json FROM records WHERE session_id = ? AND sequence < ? "
            "AND json_extract(record_json, '$.codex_activity') "
            "IN ('turn_completed', 'turn_interrupted') ORDER BY sequence DESC LIMIT ?",
            (session_id, before_sequence, limit),
        ).fetchall()
        return [ReplayRecord.model_validate_json(row[0]) for row in reversed(rows)]

    def get_record(self, session_id: str, sequence: int) -> ReplayRecord:
        row = self.connection.execute(
            "SELECT record_json FROM records WHERE session_id = ? AND sequence = ?",
            (session_id, sequence),
        ).fetchone()
        if row is None:
            raise KeyError("unknown replay record")
        return ReplayRecord.model_validate_json(row[0])

    def current_sequence(self, session_id: str) -> int:
        return self._next_sequence(session_id) - 1

    def get_manifest(self, manifest_id: str) -> SnapshotManifest:
        row = self.connection.execute(
            "SELECT manifest_json FROM manifests WHERE id = ?", (manifest_id,)
        ).fetchone()
        if row is None:
            raise KeyError(f"unknown replay manifest: {manifest_id}")
        return SnapshotManifest.model_validate_json(row["manifest_json"])

    def get_content(self, digest: str) -> bytes:
        path = self._object_path(digest)
        try:
            data = path.read_bytes()
        except FileNotFoundError as exc:
            raise ReplayStoreError(f"missing content object: {digest}") from exc
        if hashlib.sha256(data).hexdigest() != digest:
            raise ReplayStoreError(f"corrupt content object: {digest}")
        return data

    def validate(self) -> list[str]:
        errors: list[str] = []
        rows = self.connection.execute(
            "SELECT DISTINCT content_sha256, size FROM manifest_files ORDER BY content_sha256"
        ).fetchall()
        for row in rows:
            digest = str(row["content_sha256"])
            try:
                data = self.get_content(digest)
            except ReplayStoreError as exc:
                errors.append(str(exc))
                continue
            if len(data) != int(row["size"]):
                errors.append(f"content object size mismatch: {digest}")
        return errors

    def add_test_evidence(self, evidence: StructuredTestEvidence) -> None:
        self._session_row(evidence.session_id)
        if evidence.associated_manifest_id is not None:
            self.get_manifest(evidence.associated_manifest_id)
            linked = self.connection.execute(
                "SELECT 1 FROM records WHERE session_id = ? AND manifest_id = ?",
                (evidence.session_id, evidence.associated_manifest_id),
            ).fetchone()
            if linked is None:
                raise ReplayStoreError("test evidence manifest is not in this session")
        if evidence.command_record_id is not None:
            linked_command = self.connection.execute(
                "SELECT record_json FROM records WHERE session_id = ? AND id = ?",
                (evidence.session_id, evidence.command_record_id),
            ).fetchone()
            if linked_command is None:
                raise ReplayStoreError("test evidence command record is not in this session")
            command_record = ReplayRecord.model_validate_json(linked_command["record_json"])
        else:
            command_record = None
        if (
            evidence.association == TestAssociation.NEARBY_UNVERIFIED
            and evidence.associated_manifest_id is not None
        ):
            raise ReplayStoreError("nearby unverified evidence cannot claim a manifest identity")
        if evidence.association == TestAssociation.CONTROLLED_NO_WRITE and (
            command_record is None
            or command_record.before_manifest_id is None
            or command_record.before_manifest_id != command_record.after_manifest_id
            or command_record.after_manifest_id != evidence.associated_manifest_id
        ):
            raise ReplayStoreError(
                "controlled no-write test evidence requires an unchanged command boundary"
            )
        try:
            with self.connection:
                self.connection.execute(
                    "INSERT INTO test_evidence VALUES (?, ?, ?, ?, ?)",
                    (
                        evidence.id,
                        evidence.session_id,
                        evidence.observed_at.isoformat(),
                        evidence.associated_manifest_id,
                        evidence.model_dump_json(),
                    ),
                )
        except sqlite3.IntegrityError as exc:
            raise ReplayStoreError(f"test evidence already exists: {evidence.id}") from exc

    def list_test_evidence(self, session_id: str) -> list[StructuredTestEvidence]:
        self._session_row(session_id)
        rows = self.connection.execute(
            "SELECT record_json FROM test_evidence WHERE session_id = ? ORDER BY observed_at, id",
            (session_id,),
        ).fetchall()
        return [StructuredTestEvidence.model_validate_json(row["record_json"]) for row in rows]

    def test_evidence_for_selection(
        self, session_id: str, record_id: str, manifest_id: str | None,
    ) -> list[StructuredTestEvidence]:
        rows = self.connection.execute(
            "SELECT record_json FROM test_evidence WHERE session_id = ? AND ("
            "json_extract(record_json, '$.command_record_id') = ? OR "
            "(associated_manifest_id = ? AND json_extract(record_json, '$.association') "
            "IN ('content_identity', 'controlled_no_write'))) "
            "ORDER BY observed_at DESC, id LIMIT 2",
            (session_id, record_id, manifest_id),
        ).fetchall()
        return [StructuredTestEvidence.model_validate_json(row["record_json"]) for row in rows]

    def delete_session(self, session_id: str) -> None:
        self._session_row(session_id)
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            self.connection.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
            self.connection.execute(
                "DELETE FROM manifest_files WHERE manifest_id NOT IN "
                "(SELECT DISTINCT manifest_id FROM records WHERE manifest_id IS NOT NULL)"
            )
            self.connection.execute(
                "DELETE FROM manifests WHERE id NOT IN "
                "(SELECT DISTINCT manifest_id FROM records WHERE manifest_id IS NOT NULL)"
            )
        with self.connection:
            # Serialize collection with object writes, which precede manifest commits.
            self.connection.execute("BEGIN IMMEDIATE")
            referenced = {
                str(row["content_sha256"])
                for row in self.connection.execute(
                    "SELECT DISTINCT content_sha256 FROM manifest_files"
                )
            }
            for directory in self.objects.iterdir():
                if not directory.is_dir() or directory.is_symlink():
                    continue
                for path in directory.iterdir():
                    if path.is_file() and path.name not in referenced:
                        path.unlink()
                with contextlib.suppress(OSError):
                    directory.rmdir()

    def get_cursor(self, session_id: str, source_name: str) -> sqlite3.Row | None:
        row = self.connection.execute(
            "SELECT * FROM ingestion_cursors WHERE session_id = ? AND source_name = ?",
            (session_id, source_name),
        ).fetchone()
        return cast(sqlite3.Row | None, row)

    def get_codex_cursor(self, session_id: str, codex_session_id: str) -> CodexCursor | None:
        name = CODEX_CURSOR_PREFIX + codex_session_id
        rows = self.connection.execute(
            "SELECT * FROM ingestion_cursors WHERE state_json IS NOT NULL "
            "AND source_name GLOB 'codex-live:*' "
            "AND source_name = ?", (name,),
        )
        cursor = None
        for row in rows:
            if row["session_id"] != session_id or row["source_name"] != name:
                raise ReplayStoreError("Codex session or recording is already bound elsewhere")
            state = json.loads(row["state_json"])
            state.update({key: row[key] for key in ("device", "inode", "offset", "generation")})
            cursor = CodexCursor(**state)
        return cursor

    def codex_threads(self, session_id: str, *, limit: int) -> tuple[str, ...]:
        rows = self.connection.execute(
            "SELECT source_name FROM ingestion_cursors WHERE session_id = ? "
            "AND state_json IS NOT NULL AND source_name GLOB 'codex-live:*' "
            "ORDER BY source_name DESC LIMIT ?", (session_id, limit),
        )
        return tuple(str(row["source_name"]).removeprefix(CODEX_CURSOR_PREFIX) for row in rows)

    def commit_codex_batch(
        self,
        session_id: str,
        codex_session_id: str,
        *,
        previous: CodexCursor | None,
        updated: CodexCursor,
        records: Sequence[ReplayRecord],
    ) -> tuple[int, CodexCursor] | None:
        """Publish source progress and normalized evidence in the same SQLite transaction."""
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            session = self.get_session(session_id)
            if session.status != SessionStatus.ACTIVE:
                raise ReplayStoreError("replay session is stopped")
            if self.get_codex_cursor(session_id, codex_session_id) != previous:
                return None
            limit = min(session.limits.max_store_bytes, CODEX_ACTIVITY_MAX_BYTES)
            other_bytes = self.connection.execute(
                "SELECT COALESCE(SUM(json_extract(state_json, '$.stored_bytes')), 0) "
                "FROM ingestion_cursors WHERE session_id = ? AND source_name GLOB 'codex-live:*' "
                "AND source_name != ?", (session_id, CODEX_CURSOR_PREFIX + codex_session_id),
            ).fetchone()[0]
            sequence = self._next_sequence(session_id)
            stored_bytes = updated.stored_bytes
            committed = 0
            for record in records:
                if record.session_id != session_id or record.codex_session_id != codex_session_id:
                    raise ReplayStoreError("Codex activity does not match the recording binding")
                if self.connection.execute(
                    "SELECT 1 FROM records WHERE session_id = ? AND id = ?",
                    (session_id, record.id),
                ).fetchone():
                    continue
                record = record.model_copy(update={"sequence": sequence})
                record_bytes = len(record.model_dump_json().encode("utf-8"))
                if stored_bytes + record_bytes + other_bytes > limit:
                    # Reserve one terminal marker even when the configured budget is tiny.
                    self._insert_record(ReplayRecord(
                        id=f"codex-budget:{codex_session_id}",
                        session_id=session_id,
                        sequence=sequence,
                        source_identity=f"{CODEX_CURSOR_PREFIX}{codex_session_id}:budget",
                        source_offset=0,
                        record_type=RecordKind.GAP,
                        captured_at=record.observed_at or record.captured_at,
                        observed_at=record.observed_at,
                        provenance=CODEX_ROLLOUT_PROVENANCE,
                        codex_session_id=codex_session_id,
                        completeness=Completeness.MISSING,
                        attribution_status=AttributionStatus.NOT_APPLICABLE,
                        partial=True,
                        gap_reason="codex_activity_storage_limit",
                    ))
                    updated = replace(updated, exhausted=True)
                    committed += 1
                    break
                self._insert_record(record)
                stored_bytes += record_bytes
                committed += 1
                sequence += 1
            updated = replace(updated, stored_bytes=stored_bytes)
            state = asdict(updated)
            for key in ("device", "inode", "offset", "generation"):
                del state[key]
            cursor_write = self.connection.execute(
                "INSERT INTO ingestion_cursors "
                "(session_id, source_name, generation, device, inode, offset, state_json) "
                "VALUES (?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(session_id, source_name) DO UPDATE SET "
                "generation=excluded.generation, device=excluded.device, inode=excluded.inode, "
                "offset=excluded.offset, state_json=excluded.state_json "
                "WHERE ingestion_cursors.state_json IS NOT NULL",
                (
                    session_id, CODEX_CURSOR_PREFIX + codex_session_id, updated.generation,
                    updated.device, updated.inode, updated.offset, _canonical_json(state),
                ),
            )
            if cursor_write.rowcount != 1:
                raise ReplayStoreError("Codex cursor conflicts with an older capture source name")
        return committed, updated

    def set_cursor(
        self,
        session_id: str,
        source_name: str,
        *,
        generation: int,
        device: int,
        inode: int,
        offset: int,
        last_source_sequence: int | None,
    ) -> None:
        if source_name.startswith(CODEX_CURSOR_PREFIX):
            raise ReplayStoreError("capture source name uses the reserved Codex namespace")
        with self.connection:
            self.connection.execute(
                "INSERT INTO ingestion_cursors "
                "(session_id, source_name, generation, device, inode, offset, "
                "last_source_sequence) "
                "VALUES (?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(session_id, source_name) DO UPDATE SET "
                "generation=excluded.generation, device=excluded.device, inode=excluded.inode, "
                "offset=excluded.offset, last_source_sequence=excluded.last_source_sequence",
                (
                    session_id,
                    source_name,
                    generation,
                    device,
                    inode,
                    offset,
                    last_source_sequence,
                ),
            )
