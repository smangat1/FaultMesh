"""Conservative discovery and lightweight indexing for local agent history."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
from collections.abc import Iterable
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from faultmesh.replay.claude_history import KNOWN_CLAUDE_FORMAT_VERSIONS, claude_user_prompt
from faultmesh.replay.codex_history import (
    PAGINATED_CODEX_VERSION,
    codex_prompt_preview_inputs,
    supported_codex_history,
)
from faultmesh.replay.history_context import prompt_title_line, strip_injected_context
from faultmesh.replay.privacy import redact_history_text
from faultmesh.replay.thread_history import ThreadHistoryError, ThreadHistoryReader

DEFAULT_MAX_SOURCE_BYTES = 64 * 1024 * 1024
DEFAULT_PREVIEW_CHARACTERS = 160
HistoryTool = Literal["codex", "claude_code"]
ParseStatus = Literal["ok", "partial", "unsupported"]
HistoryState = Literal["active", "archived"]
ProjectVisibility = Literal["normal", "system_temp"]
CatalogStatus = Literal["ok", "missing", "unsupported", "unreadable"]


class HistoryRootStatus(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    tool: HistoryTool
    status: Literal["ok", "missing", "unreadable"]
    file_count: int = Field(ge=0)
    message: str
    active_file_count: int | None = Field(default=None, ge=0)
    archived_file_count: int | None = Field(default=None, ge=0)
    catalog_status: CatalogStatus | None = None
    catalog_message: str | None = None
    thread_history_status: CatalogStatus | None = None
    thread_history_message: str | None = None


class HistorySessionIndex(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    session_id: str
    tool: HistoryTool
    project_group_key: str
    project_display_name: str
    started_at: datetime
    ended_at: datetime
    prompt_count: int | None = Field(ge=0)
    first_prompt_preview: str | None = None
    format_version: str | None = None
    parse_status: ParseStatus
    unsupported_reason: str | None = None
    source_file_sha256: str
    redaction_types: list[str] = Field(default_factory=list)
    history_state: HistoryState | None = None
    project_visibility: ProjectVisibility | None = None
    source_title: str | None = None
    catalog_first_user_message_preview: str | None = None
    catalog_preview: str | None = None
    catalog_matched: bool | None = None
    injected_context_messages: int | None = Field(default=None, ge=0)


class HistoryDiscoveryResult(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    roots: list[HistoryRootStatus]
    sessions: list[HistorySessionIndex]


class HistoryFileChange(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    source_key: str
    tool: HistoryTool
    change: Literal["added", "modified", "removed"]
    mtime_ns: int = Field(ge=0)
    size: int = Field(ge=0)


def default_codex_history_root() -> Path:
    codex_home = os.environ.get("CODEX_HOME")
    return (
        Path(codex_home).expanduser() / "sessions"
        if codex_home
        else Path.home() / ".codex" / "sessions"
    )


def default_codex_catalog_path() -> Path:
    sqlite_home = os.environ.get("CODEX_SQLITE_HOME")
    if sqlite_home:
        return Path(sqlite_home).expanduser() / "state_5.sqlite"
    return default_codex_history_root().parent / "state_5.sqlite"


def default_codex_thread_history_path() -> Path:
    sqlite_home = os.environ.get("CODEX_SQLITE_HOME")
    if sqlite_home:
        return Path(sqlite_home).expanduser() / "thread_history_1.sqlite"
    return default_codex_history_root().parent / "thread_history_1.sqlite"


def default_claude_history_root() -> Path:
    return Path.home() / ".claude" / "projects"


def _history_files(root: Path, tool: HistoryTool) -> tuple[list[Path], bool]:
    files: list[Path] = []
    unreadable = False

    def on_error(_error: OSError) -> None:
        nonlocal unreadable
        unreadable = True

    try:
        for current, directories, names in os.walk(root, followlinks=False, onerror=on_error):
            current_path = Path(current)
            directories[:] = [
                name for name in directories if not (current_path / name).is_symlink()
            ]
            for name in names:
                path = current_path / name
                if path.is_symlink() or not path.is_file():
                    continue
                is_codex_history = tool == "codex" and (
                    name.endswith(".jsonl") or name.endswith(".jsonl.zst")
                )
                is_claude_history = tool == "claude_code" and name.endswith(".jsonl")
                if is_codex_history or is_claude_history:
                    files.append(path)
    except OSError:
        unreadable = True
    return sorted(files), unreadable


def _source_digest(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _read_bounded(
    path: Path,
    *,
    max_source_bytes: int,
    zstd_executable: Path | str | None,
    allow_zstd_lookup: bool,
) -> tuple[bytes | None, str, str | None]:
    try:
        digest, size = _source_digest(path)
    except OSError:
        return None, hashlib.sha256(str(path).encode()).hexdigest(), "history_source_unreadable"
    if size > max_source_bytes:
        return None, digest, "source_exceeds_configured_read_limit"
    if not path.name.endswith(".jsonl.zst"):
        try:
            return path.read_bytes(), digest, None
        except OSError:
            return None, digest, "history_source_unreadable"

    executable = str(zstd_executable) if zstd_executable is not None else None
    if executable is None and allow_zstd_lookup:
        executable = shutil.which("zstd")
    if executable is None:
        return None, digest, "zstd_executable_not_found"
    try:
        process = subprocess.Popen(
            [executable, "--decompress", "--stdout", "--quiet", "--", str(path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    except OSError:
        return None, digest, "zstd_decompression_failed"
    assert process.stdout is not None
    try:
        data = process.stdout.read(max_source_bytes + 1)
        if len(data) > max_source_bytes:
            process.kill()
            process.wait(timeout=5)
            return None, digest, "decompressed_source_exceeds_configured_read_limit"
        return_code = process.wait(timeout=30)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)
        return None, digest, "zstd_decompression_failed"
    if return_code != 0:
        return None, digest, "zstd_decompression_failed"
    return data, digest, None


def _parse_datetime(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def _project_identity(value: str | None, display_fallback: str) -> tuple[str, str]:
    normalized = (value or "").replace("\\", "/").rstrip("/")
    key = hashlib.sha256(normalized.encode()).hexdigest()
    return key, normalized.rsplit("/", 1)[-1] if normalized else display_fallback


def _is_within(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip("/") + "/")


def _project_visibility(value: str | None) -> ProjectVisibility:
    if not value:
        return "normal"
    normalized = os.path.realpath(os.path.expanduser(value)).replace("\\", "/").rstrip("/")
    roots = {
        "/var/folders",
        "/private/var/folders",
        "/private/tmp",
        "/tmp",
        "/var/tmp",
        "/dev/shm",
    }
    tmpdir = os.environ.get("TMPDIR")
    if tmpdir:
        roots.add(os.path.realpath(os.path.expanduser(tmpdir)).replace("\\", "/").rstrip("/"))
    return "system_temp" if any(_is_within(normalized, root) for root in roots) else "normal"


def _bounded_catalog_text(value: object) -> tuple[str | None, list[str]]:
    if not isinstance(value, str) or not value:
        return None, []
    prompt, _injected = strip_injected_context(value)
    if prompt is None:
        return None, []
    redacted = redact_history_text(prompt, 4 * DEFAULT_PREVIEW_CHARACTERS)
    text = str(redacted.value).replace("\n", " ")[:DEFAULT_PREVIEW_CHARACTERS]
    return text, list(redacted.redaction_types)


def _catalog_datetime(value: object) -> datetime | None:
    parsed = _parse_datetime(value)
    if parsed is not None:
        return parsed
    if not isinstance(value, int | float):
        return None
    seconds = float(value)
    while seconds > 10_000_000_000:
        seconds /= 1000
    try:
        return datetime.fromtimestamp(seconds, tz=UTC)
    except (OSError, OverflowError, ValueError):
        return None


@dataclass(frozen=True)
class _CatalogThread:
    session_id: str
    rollout_path: str | None
    created_at: datetime | None
    cwd: str | None
    title: str | None
    first_user_message: str | None
    preview: str | None
    archived: bool | None


def _read_catalog(path: Path) -> tuple[list[_CatalogThread], CatalogStatus, str]:
    if not path.is_file():
        return [], "missing", "Codex thread catalog is absent"
    allowed = (
        "id",
        "rollout_path",
        "created_at",
        "cwd",
        "title",
        "first_user_message",
        "preview",
        "archived",
    )
    try:
        uri = f"{path.resolve().as_uri()}?mode=ro&immutable=1"
        connection = sqlite3.connect(uri, uri=True)
        try:
            columns = {
                str(row[1]) for row in connection.execute("PRAGMA table_info(threads)").fetchall()
            }
            if "id" not in columns:
                return [], "unsupported", "Codex thread catalog has no usable threads table"
            selected = [column for column in allowed if column in columns]
            quoted = ", ".join(f'"{column}"' for column in selected)
            rows = connection.execute(f"SELECT {quoted} FROM threads").fetchall()
        finally:
            connection.close()
    except (OSError, sqlite3.Error):
        return [], "unreadable", "Codex thread catalog could not be read immutably"

    output: list[_CatalogThread] = []
    for row in rows:
        values = dict(zip(selected, row, strict=True))
        session_value = values.get("id")
        if not isinstance(session_value, str) or not session_value:
            continue
        archived_value = values.get("archived")
        output.append(
            _CatalogThread(
                session_id=session_value,
                rollout_path=(
                    values.get("rollout_path")
                    if isinstance(values.get("rollout_path"), str)
                    else None
                ),
                created_at=_catalog_datetime(values.get("created_at")),
                cwd=values.get("cwd") if isinstance(values.get("cwd"), str) else None,
                title=values.get("title") if isinstance(values.get("title"), str) else None,
                first_user_message=(
                    values.get("first_user_message")
                    if isinstance(values.get("first_user_message"), str)
                    else None
                ),
                preview=(values.get("preview") if isinstance(values.get("preview"), str) else None),
                archived=bool(archived_value) if archived_value is not None else None,
            )
        )
    return output, "ok", "Codex thread catalog enriched matching sessions"


def _fallback_time(path: Path) -> datetime:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, tz=UTC)
    except OSError:
        return datetime.fromtimestamp(0, tz=UTC)


def _unsupported_index(
    path: Path,
    *,
    tool: HistoryTool,
    digest: str,
    reason: str,
    history_state: HistoryState | None = None,
) -> HistorySessionIndex:
    timestamp = _fallback_time(path)
    project_key, project_display = _project_identity(None, "Unknown project")
    return HistorySessionIndex(
        session_id=f"{tool}-history-{digest[:16]}",
        tool=tool,
        project_group_key=project_key,
        project_display_name=project_display,
        started_at=timestamp,
        ended_at=timestamp,
        prompt_count=None,
        format_version=None,
        parse_status="unsupported",
        unsupported_reason=reason,
        source_file_sha256=digest,
        history_state=history_state,
        project_visibility="normal",
    )


def _json_objects(data: bytes) -> tuple[list[dict[str, object]], bool]:
    values: list[dict[str, object]] = []
    corrupt = False
    for raw_line in data.splitlines():
        if not raw_line.strip():
            continue
        try:
            value = json.loads(raw_line)
        except (UnicodeDecodeError, json.JSONDecodeError):
            corrupt = True
            continue
        if not isinstance(value, dict):
            corrupt = True
            continue
        values.append(value)
    return values, corrupt


def _preview(prompts: list[str], preview_characters: int) -> tuple[str | None, list[str]]:
    if not prompts:
        return None, []
    redacted = redact_history_text(prompts[0], max(1024, preview_characters * 4))
    value = prompt_title_line(str(redacted.value))[:preview_characters]
    return value, list(redacted.redaction_types)


def _index_codex(
    path: Path,
    *,
    history_state: HistoryState = "active",
    max_source_bytes: int,
    preview_characters: int,
    zstd_executable: Path | str | None,
    allow_zstd_lookup: bool,
) -> HistorySessionIndex:
    data, digest, read_error = _read_bounded(
        path,
        max_source_bytes=max_source_bytes,
        zstd_executable=zstd_executable,
        allow_zstd_lookup=allow_zstd_lookup,
    )
    if data is None:
        return _unsupported_index(
            path,
            tool="codex",
            digest=digest,
            reason=read_error or "history_source_read_failed",
            history_state=history_state,
        )
    values, corrupt = _json_objects(data)
    metadata: dict[str, object] | None = None
    for value in values:
        payload = value.get("payload")
        if value.get("type") == "session_meta" and isinstance(payload, dict):
            metadata = payload
            break
    if metadata is None:
        return _unsupported_index(
            path,
            tool="codex",
            digest=digest,
            reason="empty_codex_history" if not values else "missing_session_meta",
            history_state=history_state,
        )
    format_value = metadata.get("cli_version")
    format_version = format_value if isinstance(format_value, str) else None
    session_value = metadata.get("session_id") or metadata.get("id")
    session_id = (
        session_value
        if isinstance(session_value, str) and session_value
        else f"codex-history-{digest[:16]}"
    )
    cwd_value = metadata.get("cwd")
    cwd = cwd_value if isinstance(cwd_value, str) else None
    project_key, project_display = _project_identity(cwd, "Unknown project")
    timestamps = [
        parsed
        for value in values
        for parsed in [_parse_datetime(value.get("timestamp"))]
        if parsed is not None
    ]
    metadata_time = _parse_datetime(metadata.get("timestamp"))
    if metadata_time is not None:
        timestamps.append(metadata_time)
    fallback = _fallback_time(path)
    prompts, injected_context_messages = codex_prompt_preview_inputs(
        values, paginated=format_version == PAGINATED_CODEX_VERSION,
    )
    preview, redaction_types = _preview(prompts, preview_characters)
    unsupported = not supported_codex_history(format_version, metadata.get("history_mode"))
    return HistorySessionIndex(
        session_id=session_id,
        tool="codex",
        project_group_key=project_key,
        project_display_name=project_display,
        started_at=min(timestamps) if timestamps else fallback,
        ended_at=max(timestamps) if timestamps else fallback,
        prompt_count=None if unsupported else len(prompts),
        first_prompt_preview=preview,
        format_version=format_version,
        parse_status="unsupported" if unsupported else ("partial" if corrupt else "ok"),
        unsupported_reason="unsupported_codex_format_version" if unsupported else None,
        source_file_sha256=digest,
        redaction_types=redaction_types,
        history_state=history_state,
        project_visibility=_project_visibility(cwd),
        injected_context_messages=injected_context_messages,
    )


def _index_claude(
    path: Path,
    *,
    max_source_bytes: int,
    preview_characters: int,
) -> HistorySessionIndex:
    data, digest, read_error = _read_bounded(
        path,
        max_source_bytes=max_source_bytes,
        zstd_executable=None,
        allow_zstd_lookup=False,
    )
    if data is None:
        return _unsupported_index(
            path,
            tool="claude_code",
            digest=digest,
            reason=read_error or "history_source_read_failed",
        )
    values, corrupt = _json_objects(data)
    metadata = next(iter(values), None)
    if metadata is None:
        return _unsupported_index(
            path, tool="claude_code", digest=digest, reason="empty_claude_history"
        )
    format_value = metadata.get("formatVersion")
    format_version = format_value if isinstance(format_value, str) else None
    session_value = metadata.get("sessionId")
    session_id = (
        session_value
        if isinstance(session_value, str) and session_value
        else f"claude-history-{digest[:16]}"
    )
    raw_project_name = path.parent.name
    decoded = raw_project_name.replace("-", "/")
    if not decoded.startswith("/"):
        decoded = f"/{decoded}"
    project_key, project_display = _project_identity(decoded, "Unknown project")
    timestamps = [
        parsed
        for value in values
        for parsed in [_parse_datetime(value.get("timestamp"))]
        if parsed is not None
    ]
    fallback = _fallback_time(path)
    seen_uuids: set[str] = set()
    prompts = []
    for value in values:
        identity = value.get("uuid")
        if isinstance(identity, str) and identity:
            if identity in seen_uuids:
                continue
            seen_uuids.add(identity)
        if value.get("formatVersion") == format_version and (text := claude_user_prompt(value)):
            prompts.append(text)
    preview, redaction_types = _preview(prompts, preview_characters)
    unsupported = format_version not in KNOWN_CLAUDE_FORMAT_VERSIONS
    return HistorySessionIndex(
        session_id=session_id,
        tool="claude_code",
        project_group_key=project_key,
        project_display_name=project_display,
        started_at=min(timestamps) if timestamps else fallback,
        ended_at=max(timestamps) if timestamps else fallback,
        prompt_count=None if unsupported else len(prompts),
        first_prompt_preview=preview,
        format_version=format_version,
        parse_status="unsupported" if unsupported else ("partial" if corrupt else "ok"),
        unsupported_reason="unsupported_claude_format_version" if unsupported else None,
        source_file_sha256=digest,
        redaction_types=redaction_types,
        project_visibility=_project_visibility(decoded),
    )


def _normalized_path_key(value: str | Path) -> str:
    return os.path.realpath(os.path.expanduser(str(value)))


def _catalog_fields(thread: _CatalogThread) -> tuple[dict[str, object], list[str]]:
    source_title, title_types = _bounded_catalog_text(thread.title)
    first_message, first_types = _bounded_catalog_text(thread.first_user_message)
    preview, preview_types = _bounded_catalog_text(thread.preview)
    return (
        {
            "source_title": source_title,
            "catalog_first_user_message_preview": first_message,
            "catalog_preview": preview,
            "catalog_matched": True,
        },
        sorted(set(title_types + first_types + preview_types)),
    )


def _enrich_from_catalog(
    indexed: list[tuple[HistorySessionIndex, Path]],
    threads: list[_CatalogThread],
    *,
    projection: ThreadHistoryReader | None = None,
    preview_characters: int = DEFAULT_PREVIEW_CHARACTERS,
) -> list[HistorySessionIndex]:
    by_id = {session.session_id: position for position, (session, _path) in enumerate(indexed)}
    by_path = {
        _normalized_path_key(path): position for position, (_session, path) in enumerate(indexed)
    }
    output = [session for session, _path in indexed]
    for thread in threads:
        position = by_id.get(thread.session_id)
        if position is None and thread.rollout_path:
            position = by_path.get(_normalized_path_key(thread.rollout_path))
        fields, catalog_redactions = _catalog_fields(thread)
        if position is not None:
            existing = output[position]
            output[position] = existing.model_copy(
                update={
                    **fields,
                    "redaction_types": sorted(set(existing.redaction_types + catalog_redactions)),
                }
            )
            continue
        if thread.rollout_path and Path(thread.rollout_path).expanduser().is_file():
            continue
        timestamp = thread.created_at or datetime.fromtimestamp(0, tz=UTC)
        project_key, project_display = _project_identity(thread.cwd, "Unknown project")
        digest = hashlib.sha256(
            f"catalog-thread:{thread.session_id}:{thread.rollout_path or ''}".encode()
        ).hexdigest()
        prompt_count = 0
        first_prompt_preview: str | None = None
        preview_redactions: list[str] = []
        started_at = timestamp
        ended_at = timestamp
        parse_status: ParseStatus = "unsupported"
        unsupported_reason: str | None = "rollout_file_missing"
        injected_context_messages = 0
        format_version: str | None = None
        if projection is not None:
            facts = projection.thread_facts(thread.session_id)
            if facts.exists:
                prompt_count = facts.user_message_count
                if facts.first_user_message is not None:
                    first_prompt_preview, preview_redactions = _preview(
                        [facts.first_user_message], preview_characters
                    )
                started_at = (
                    _catalog_datetime(facts.created_at_ms_min) or thread.created_at or timestamp
                )
                ended_at = _catalog_datetime(facts.created_at_ms_max) or started_at
                parse_status = "partial"
                unsupported_reason = None
                injected_context_messages = facts.injected_context_messages
                migration = projection.schema.latest_migration_version
                format_version = (
                    f"thread-history-{migration}" if migration is not None else "thread-history"
                )
        output.append(
            HistorySessionIndex(
                session_id=thread.session_id,
                tool="codex",
                project_group_key=project_key,
                project_display_name=project_display,
                started_at=started_at,
                ended_at=ended_at,
                prompt_count=prompt_count,
                first_prompt_preview=first_prompt_preview,
                format_version=format_version,
                parse_status=parse_status,
                unsupported_reason=unsupported_reason,
                source_file_sha256=digest,
                redaction_types=sorted(set(catalog_redactions + preview_redactions)),
                history_state="archived" if thread.archived else "active",
                project_visibility=_project_visibility(thread.cwd),
                injected_context_messages=injected_context_messages,
                source_title=(
                    fields["source_title"] if isinstance(fields["source_title"], str) else None
                ),
                catalog_first_user_message_preview=(
                    fields["catalog_first_user_message_preview"]
                    if isinstance(fields["catalog_first_user_message_preview"], str)
                    else None
                ),
                catalog_preview=(
                    fields["catalog_preview"]
                    if isinstance(fields["catalog_preview"], str)
                    else None
                ),
                catalog_matched=True,
            )
        )
    return output


def discover_history(
    *,
    codex_root: Path | None = None,
    claude_root: Path | None = None,
    max_source_bytes: int = DEFAULT_MAX_SOURCE_BYTES,
    preview_characters: int = DEFAULT_PREVIEW_CHARACTERS,
    zstd_executable: Path | str | None = None,
    allow_zstd_lookup: bool = True,
    catalog_path: Path | None = None,
    thread_history_path: Path | None = None,
) -> HistoryDiscoveryResult:
    """Index supported dotfolder histories without constructing full replay records."""
    active_codex_root = codex_root or default_codex_history_root()
    archived_codex_root = active_codex_root.parent / "archived_sessions"
    resolved_catalog_path = (
        catalog_path
        if catalog_path is not None
        else (
            active_codex_root.parent / "state_5.sqlite"
            if codex_root is not None
            else default_codex_catalog_path()
        )
    )
    resolved_thread_history_path = (
        thread_history_path
        if thread_history_path is not None
        else (
            active_codex_root.parent / "thread_history_1.sqlite"
            if codex_root is not None
            else default_codex_thread_history_path()
        )
    )
    active_files, active_unreadable = (
        _history_files(active_codex_root, "codex") if active_codex_root.is_dir() else ([], False)
    )
    archived_files, archived_unreadable = (
        _history_files(archived_codex_root, "codex")
        if archived_codex_root.is_dir()
        else ([], False)
    )
    catalog_threads, catalog_status, catalog_message = _read_catalog(resolved_catalog_path)
    projection: ThreadHistoryReader | None = None
    thread_history_status: CatalogStatus
    thread_history_message: str
    if not resolved_thread_history_path.is_file():
        thread_history_status = "missing"
        thread_history_message = "Codex projected thread history is absent"
    else:
        try:
            projection = ThreadHistoryReader(resolved_thread_history_path)
            if projection.schema.items_available:
                thread_history_status = "ok"
                thread_history_message = "Codex projected thread history indexed"
            else:
                projection.close()
                projection = None
                thread_history_status = "unsupported"
                thread_history_message = "Codex projected thread history schema is unsupported"
        except (ThreadHistoryError, OSError):
            thread_history_status = "unreadable"
            thread_history_message = "Codex projected thread history could not be read immutably"

    indexed_codex: list[tuple[HistorySessionIndex, Path]] = []
    seen_codex_ids: set[str] = set()
    codex_trees: tuple[tuple[HistoryState, list[Path]], ...] = (
        ("active", active_files),
        ("archived", archived_files),
    )
    for history_state, files in codex_trees:
        for path in files:
            indexed = _index_codex(
                path,
                history_state=history_state,
                max_source_bytes=max_source_bytes,
                preview_characters=preview_characters,
                zstd_executable=zstd_executable,
                allow_zstd_lookup=allow_zstd_lookup,
            )
            if indexed.session_id in seen_codex_ids:
                continue
            seen_codex_ids.add(indexed.session_id)
            indexed_codex.append((indexed, path))

    try:
        sessions = _enrich_from_catalog(
            indexed_codex,
            catalog_threads,
            projection=projection,
            preview_characters=preview_characters,
        )
    except ThreadHistoryError:
        thread_history_status = "unreadable"
        thread_history_message = "Codex projected thread history could not be read immutably"
        sessions = _enrich_from_catalog(indexed_codex, catalog_threads)
    finally:
        if projection is not None:
            projection.close()

    roots: list[HistoryRootStatus] = []
    codex_root_missing = not active_codex_root.is_dir() and not archived_codex_root.is_dir()
    codex_unreadable = active_unreadable or archived_unreadable
    roots.append(
        HistoryRootStatus(
            tool="codex",
            status=(
                "missing" if codex_root_missing else ("unreadable" if codex_unreadable else "ok")
            ),
            file_count=len(active_files) + len(archived_files),
            message=(
                "default history roots are absent"
                if codex_root_missing
                else (
                    "history roots could not be read completely"
                    if codex_unreadable
                    else "active and archived history roots indexed"
                )
            ),
            active_file_count=len(active_files),
            archived_file_count=len(archived_files),
            catalog_status=catalog_status,
            catalog_message=catalog_message,
            thread_history_status=thread_history_status,
            thread_history_message=thread_history_message,
        )
    )

    configured_claude_root = claude_root or default_claude_history_root()
    if not configured_claude_root.is_dir():
        roots.append(
            HistoryRootStatus(
                tool="claude_code",
                status="missing",
                file_count=0,
                message="default history root is absent",
            )
        )
    else:
        claude_files, claude_unreadable = _history_files(configured_claude_root, "claude_code")
        roots.append(
            HistoryRootStatus(
                tool="claude_code",
                status="unreadable" if claude_unreadable else "ok",
                file_count=len(claude_files),
                message=(
                    "history root could not be read completely"
                    if claude_unreadable
                    else "history root indexed"
                ),
            )
        )
        sessions.extend(
            _index_claude(
                path,
                max_source_bytes=max_source_bytes,
                preview_characters=preview_characters,
            )
            for path in claude_files
        )
    sessions.sort(key=lambda item: (item.started_at, item.tool, item.session_id), reverse=True)
    return HistoryDiscoveryResult(roots=roots, sessions=sessions)


def find_history_source(
    session_id: str,
    *,
    tool: HistoryTool | None = None,
    codex_root: Path | None = None,
    claude_root: Path | None = None,
    max_source_bytes: int = DEFAULT_MAX_SOURCE_BYTES,
    zstd_executable: Path | str | None = None,
    allow_zstd_lookup: bool = True,
) -> tuple[HistoryTool, Path]:
    """Resolve one indexed session to an internal source path without exposing it in output."""
    active_codex_root = codex_root or default_codex_history_root()
    configured: list[tuple[HistoryTool, Path, HistoryState | None]] = [
        ("codex", active_codex_root, "active"),
        ("codex", active_codex_root.parent / "archived_sessions", "archived"),
        ("claude_code", claude_root or default_claude_history_root(), None),
    ]
    for candidate_tool, root, history_state in configured:
        if tool is not None and tool != candidate_tool:
            continue
        if not root.is_dir():
            continue
        files, _unreadable = _history_files(root, candidate_tool)
        matches: list[Path] = []
        for path in files:
            if candidate_tool == "codex":
                indexed = _index_codex(
                    path,
                    history_state=history_state or "active",
                    max_source_bytes=max_source_bytes,
                    preview_characters=DEFAULT_PREVIEW_CHARACTERS,
                    zstd_executable=zstd_executable,
                    allow_zstd_lookup=allow_zstd_lookup,
                )
            else:
                indexed = _index_claude(
                    path,
                    max_source_bytes=max_source_bytes,
                    preview_characters=DEFAULT_PREVIEW_CHARACTERS,
                )
            if indexed.session_id == session_id:
                matches.append(path)
        if len(matches) > 1:
            raise ValueError("history session id is ambiguous within the selected source")
        if matches:
            return candidate_tool, matches[0]
    raise KeyError(f"unknown history session: {session_id}")


def find_live_codex_source(thread_id: str, *, root: Path | None = None) -> Path:
    """Locate an explicitly selected UUID by filename without opening other histories."""
    history_root = root if root is not None else default_codex_history_root()
    paths, _ = _history_files(history_root, "codex")
    suffix = f"-{thread_id}.jsonl"
    matches = [
        path for path in paths if path.name.startswith("rollout-") and path.name.endswith(suffix)
    ]
    if len(matches) != 1:
        raise ValueError("could not select one active Codex rollout; supply --rollout")
    return matches[0]


def live_codex_sources(
    project: Path, *, since_ms: int, bound_ids: tuple[str, ...], limit: int,
) -> dict[str, Path]:
    """Read the local catalog's indexed project lookup without opening unrelated rollouts."""
    catalog = default_codex_catalog_path()
    root = default_codex_history_root().resolve()
    if not catalog.is_file():
        return {}
    cwd = str(project)
    aliases = {cwd}
    if cwd.startswith(("/private/var/", "/private/tmp/")):
        aliases.add(cwd.removeprefix("/private"))
    placeholders = ",".join("?" for _ in aliases)
    uri = f"{catalog.resolve().as_uri()}?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=.05)) as db:
        db.execute("PRAGMA query_only = ON")
        rows = db.execute(
            "SELECT id, rollout_path FROM threads WHERE archived = 0 "
            f"AND cwd IN ({placeholders}) AND updated_at_ms >= ? "
            "ORDER BY updated_at_ms DESC LIMIT ?",
            (*sorted(aliases), since_ms, limit),
        ).fetchall()
        if bound_ids:
            bound = ",".join("?" for _ in bound_ids)
            rows.extend(db.execute(
                f"SELECT id, rollout_path FROM threads WHERE archived = 0 AND id IN ({bound})",
                bound_ids,
            ).fetchall())
    sources = {}
    for thread_id, rollout in rows:
        if not isinstance(thread_id, str) or not isinstance(rollout, str):
            continue
        path = Path(rollout)
        if not path.is_absolute() or path.is_symlink() or not path.name.endswith(
            f"-{thread_id}.jsonl"
        ):
            continue
        try:
            resolved = path.resolve()
        except (OSError, RuntimeError, ValueError):
            continue
        if resolved.is_relative_to(root):
            sources[thread_id] = resolved
    return sources


def _source_key(tool: HistoryTool, root: Path, path: Path) -> str:
    try:
        relative = path.relative_to(root).as_posix()
    except ValueError:
        relative = path.name
    return hashlib.sha256(f"{tool}:{root.name}:{relative}".encode()).hexdigest()


def _snapshot(
    configured: Iterable[tuple[HistoryTool, Path]],
) -> dict[str, tuple[HistoryTool, int, int]]:
    snapshot: dict[str, tuple[HistoryTool, int, int]] = {}
    for tool, root in configured:
        if not root.is_dir():
            continue
        files, _unreadable = _history_files(root, tool)
        for path in files:
            try:
                stat = path.stat()
            except OSError:
                continue
            snapshot[_source_key(tool, root, path)] = (tool, stat.st_mtime_ns, stat.st_size)
    return snapshot


class HistoryWatcher:
    """Poll history file metadata; never opens or mutates a history file."""

    def __init__(
        self,
        *,
        codex_root: Path | None = None,
        claude_root: Path | None = None,
    ) -> None:
        active_codex_root = codex_root or default_codex_history_root()
        self._configured: tuple[tuple[HistoryTool, Path], ...] = (
            ("codex", active_codex_root),
            ("codex", active_codex_root.parent / "archived_sessions"),
            ("claude_code", claude_root or default_claude_history_root()),
        )
        self._previous = _snapshot(self._configured)

    def poll(self) -> list[HistoryFileChange]:
        current = _snapshot(self._configured)
        changes: list[HistoryFileChange] = []
        for key in sorted(current.keys() - self._previous.keys()):
            tool, mtime_ns, size = current[key]
            changes.append(
                HistoryFileChange(
                    source_key=key,
                    tool=tool,
                    change="added",
                    mtime_ns=mtime_ns,
                    size=size,
                )
            )
        for key in sorted(current.keys() & self._previous.keys()):
            tool, mtime_ns, size = current[key]
            if current[key] != self._previous[key]:
                changes.append(
                    HistoryFileChange(
                        source_key=key,
                        tool=tool,
                        change="modified",
                        mtime_ns=mtime_ns,
                        size=size,
                    )
                )
        for key in sorted(self._previous.keys() - current.keys()):
            tool, _mtime_ns, _size = self._previous[key]
            changes.append(
                HistoryFileChange(
                    source_key=key,
                    tool=tool,
                    change="removed",
                    mtime_ns=0,
                    size=0,
                )
            )
        self._previous = current
        return changes
