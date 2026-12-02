"""Incremental, read-only observation of an explicitly selected Codex rollout."""

from __future__ import annotations

import errno
import hashlib
import json
import logging
import os
import re
import sqlite3
import stat
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import BinaryIO

from faultmesh.replay.capture import file_skip_reason
from faultmesh.replay.codex_history import (
    PAGINATED_CODEX_VERSION,
    _clean_text,
    _clean_value,
    _command_text,
    _event_datetime,
    _file_change_patch,
    _merge_redaction_types,
    _parse_datetime,
    _source_sequence,
    _text_content,
)
from faultmesh.replay.history_context import strip_injected_context
from faultmesh.replay.history_discovery import find_live_codex_source, live_codex_sources
from faultmesh.replay.models import (
    CODEX_ROLLOUT_PROVENANCE,
    AttributionStatus,
    CodexActivity,
    Completeness,
    RecordKind,
    ReplayRecord,
    SessionStatus,
)
from faultmesh.replay.store import CODEX_CURSOR_PREFIX, CodexCursor, ReplayStore, ReplayStoreError

# This live dialect has typed UserMessage and AgentMessage items. The separate
# historical importer retains its own version gates for older rollout dialects.
LIVE_CODEX_VERSIONS = frozenset({PAGINATED_CODEX_VERSION})
MAX_LINE_BYTES = 2 * 1024 * 1024
MAX_BATCH_BYTES = 4 * 1024 * 1024
MAX_BATCH_LINES = 64
ANCHOR_BYTES = 4096
_IDENT = re.compile(r"[a-zA-Z0-9_.:-]{1,160}")
_WRAPPER_PATCH = re.compile(r"\bapply_patch\s*\(")
_USAGE_KEYS = (
    "input_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "output_tokens",
    "total_tokens",
)
_LOG = logging.getLogger(__name__)
_LIFECYCLE = {
    "task_started": CodexActivity.TURN_STARTED,
    "task_complete": CodexActivity.TURN_COMPLETED,
    "turn_aborted": CodexActivity.TURN_INTERRUPTED,
}


@dataclass(frozen=True)
class CodexPoll:
    committed: int = 0
    next_offset: int = 0
    has_more: bool = False
    partial_tail: bool = False
    unavailable: bool = False
    exhausted: bool = False


@dataclass(frozen=True)
class _Evidence:
    activity: CodexActivity | None = None
    kind: RecordKind = RecordKind.CHECKPOINT
    native_id: str | None = None
    call_id: str | None = None
    name: str | None = None
    prompt: str | None = None
    input: object = None
    output: object = None
    patch: str | None = None
    gap: str | None = None


def _identifier(value: object) -> str | None:
    return value if isinstance(value, str) and _IDENT.fullmatch(value) else None


def _invalid_number(value: str) -> None:
    raise ValueError(f"invalid JSON number: {value}")


def _decode(raw: bytes) -> dict[str, object] | None:
    try:
        value = json.loads(raw.decode("utf-8"), parse_constant=_invalid_number)
    except (ValueError, OverflowError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def _tail(handle: BinaryIO, offset: int) -> bytes:
    start = max(0, offset - ANCHOR_BYTES)
    if hasattr(os, "pread"):
        return os.pread(handle.fileno(), offset - start, start)
    handle.seek(start)
    return handle.read(offset - start)


def _source_time(source: dict[str, object]) -> datetime | None:
    try:
        preferred = _event_datetime(source)
        if preferred is not None and preferred.timestamp() != 0:
            return preferred
    except (ValueError, OverflowError, OSError):
        pass
    timestamp = _parse_datetime(source.get("timestamp"))
    if timestamp is not None:
        return timestamp
    payload = source.get("payload")
    if source.get("type") == "event_msg" and isinstance(payload, dict):
        event = payload.get("type")
        seconds = payload.get("started_at" if event == "task_started" else "completed_at")
        if event in ("task_started", "task_complete") and isinstance(seconds, int | float):
            try:
                return datetime.fromtimestamp(seconds, tz=UTC)
            except (ValueError, OverflowError, OSError):
                pass
    return None


def _selected_fields(item: dict[str, object], *keys: str) -> dict[str, object]:
    return {key: item[key] for key in keys if key in item}


def _recorded_patch(item: dict[str, object], cwd: Path) -> tuple[str | None, bool]:
    changes = item.get("changes")
    if not isinstance(changes, dict):
        return None, False

    def relative(raw_path: object) -> str | None:
        if not isinstance(raw_path, str):
            return None
        path = Path(raw_path)
        if path.is_absolute():
            if not path.is_relative_to(cwd):
                return None
            path = path.relative_to(cwd)
        return (
            path.as_posix()
            if path.parts and ".." not in path.parts and file_skip_reason(path.as_posix()) is None
            else None
        )

    allowed = {}
    for raw_path, change in changes.items():
        path = relative(raw_path)
        if path is None or not isinstance(change, dict):
            continue
        if change.get("type") not in ("add", "delete", "update"):
            continue
        move = change.get("move_path")
        target = relative(move) if move is not None else None
        if move is not None and target is None:
            continue
        allowed[path] = {**change, "move_path": target}
    return _file_change_patch({"changes": allowed}, None), len(allowed) != len(changes)


def _missing(reason: str, *, native_id: str | None = None) -> _Evidence:
    return _Evidence(kind=RecordKind.GAP, native_id=native_id, gap=reason)


def _unsupported(reason: str) -> _Evidence:
    return _Evidence(kind=RecordKind.UNSUPPORTED, gap=reason)


def _completed_item(item: dict[str, object], cwd: Path) -> _Evidence | None:
    kind = item.get("type")
    native_id = _identifier(item.get("id"))
    if kind in ("Reasoning", "HookPrompt", "ContextCompaction"):
        return None
    if kind == "UserMessage":
        text = _text_content(item)
        if text is None:
            # A genuine prompt can contain only an attachment. Preserve its identity.
            return _Evidence(
                CodexActivity.USER_PROMPT, native_id=native_id, gap="codex_prompt_text_unavailable"
            )
        prompt, _ = strip_injected_context(text)
        return (
            _Evidence(CodexActivity.USER_PROMPT, native_id=native_id, prompt=prompt)
            if prompt
            else None
        )
    if kind in ("AgentMessage", "Plan"):
        plan = kind == "Plan"
        public_text = item.get("text") if plan else _text_content(item)
        return _Evidence(
            CodexActivity.PLAN if plan else CodexActivity.AGENT_MESSAGE,
            native_id=native_id,
            name="Plan"
            if plan
            else "FinalAnswer"
            if item.get("phase") == "final_answer"
            else "Narration",
            output=public_text if isinstance(public_text, str) else None,
            gap=None
            if isinstance(public_text, str) and public_text
            else "codex_public_text_unavailable",
        )
    if kind == "CommandExecution":
        command = _command_text(item)
        output = _selected_fields(item, "aggregated_output", "exit_code", "status", "duration")
        exit_code = output.get("exit_code")
        if isinstance(exit_code, str) and re.fullmatch(r"-?[0-9]{1,10}", exit_code):
            output["exit_code"] = int(exit_code)
        return _Evidence(
            CodexActivity.TOOL_RESULT,
            RecordKind.POST_TOOL,
            native_id,
            native_id,
            "Bash",
            input={"command": command} if command is not None else None,
            output=output,
            gap="codex_command_text_unavailable"
            if command is None
            else "codex_command_output_unavailable"
            if item.get("aggregated_output") is None
            else None,
        )
    if kind == "FileChange":
        patch, excluded = _recorded_patch(item, cwd)
        return _Evidence(
            CodexActivity.EDIT_PATCH,
            RecordKind.POST_TOOL,
            native_id,
            native_id,
            "FileChange",
            output=_selected_fields(item, "status")
            if excluded
            else _selected_fields(item, "status", "stdout", "stderr"),
            patch=patch,
            gap="codex_patch_paths_excluded"
            if excluded
            else "codex_patch_unavailable"
            if patch is None
            else None,
        )
    if kind in ("McpToolCall", "DynamicToolCall"):
        output = _selected_fields(item, "status", "duration", "success")
        result = (
            item.get("result")
            if kind == "McpToolCall"
            else _text_content({"content": item.get("content_items")})
        )
        if result is not None:
            output["result"] = result
        return _Evidence(
            CodexActivity.TOOL_RESULT,
            RecordKind.POST_TOOL,
            native_id,
            native_id,
            _identifier(item.get("tool")) or str(kind),
            input=item.get("arguments"),
            output=output,
            gap="codex_tool_result_unavailable" if result is None else None,
        )
    return _unsupported("unsupported_codex_completed_item")


def _tool_response_item(payload: dict[str, object]) -> _Evidence | None:
    kind = payload.get("type")
    if kind in ("message", "reasoning", "additional_tools", "configuration_update"):
        # Raw messages mirror typed items and can contain injected or private context.
        return None
    if kind not in (
        "function_call",
        "custom_tool_call",
        "function_call_output",
        "custom_tool_call_output",
    ):
        return _unsupported("unsupported_codex_response_item")
    call_id = _identifier(payload.get("call_id"))
    native_id = _identifier(payload.get("id")) or call_id
    if kind in ("function_call_output", "custom_tool_call_output"):
        output = payload.get("output")
        return _Evidence(
            CodexActivity.TOOL_RESULT,
            RecordKind.POST_TOOL,
            native_id,
            call_id,
            "ToolOutput",
            output=output,
            gap="codex_tool_result_unavailable" if output is None else None,
        )
    name = _identifier(payload.get("name")) or "Tool"
    detail = payload.get("input" if kind == "custom_tool_call" else "arguments")
    if name == "update_plan":
        return _Evidence(
            CodexActivity.PLAN, native_id=native_id, call_id=call_id, name="Plan", output=detail
        )
    if isinstance(detail, str) and (name == "apply_patch" or _WRAPPER_PATCH.search(detail)):
        # The typed FileChange result is the path-filtered source of patch evidence.
        return _Evidence(
            CodexActivity.TOOL_CALL,
            RecordKind.PRE_TOOL,
            native_id,
            call_id,
            name,
            gap="codex_patch_input_withheld",
        )
    return _Evidence(
        CodexActivity.TOOL_CALL,
        RecordKind.PRE_TOOL,
        native_id,
        call_id,
        name,
        input=detail,
        gap="codex_tool_input_unavailable" if detail is None else None,
    )


def _normalize(value: dict[str, object], cwd: Path) -> _Evidence | None:
    kind, payload = value.get("type"), value.get("payload")
    if kind in ("world_state", "turn_context", "retained_context"):
        return None
    if not isinstance(payload, dict):
        return _missing("codex_record_payload_unavailable")
    if kind == "session_meta":
        return _Evidence(CodexActivity.SESSION_STARTED, native_id=_identifier(payload.get("id")))
    if kind == "compacted":
        return _Evidence(CodexActivity.CONTEXT_COMPACTED)
    if kind == "token_usage_record":
        usage = {}
        for scope in ("usage", "turn_token_usage", "thread_token_usage"):
            reported = payload.get(scope)
            if isinstance(reported, dict):
                usage[scope] = {
                    key: amount
                    for key in _USAGE_KEYS
                    if type(amount := reported.get(key)) is int and 0 <= amount < 2**63
                }
        if not any(usage.values()):
            return _missing("codex_token_usage_unavailable")
        return _Evidence(
            CodexActivity.TOKEN_USAGE,
            native_id=_identifier(payload.get("response_id")),
            output=usage,
        )
    if kind == "response_item":
        return _tool_response_item(payload)
    if kind != "event_msg":
        return _unsupported("unsupported_codex_rollout_record")
    event = payload.get("type")
    if event == "error":
        message = payload.get("message")
        return _Evidence(
            CodexActivity.ERROR,
            output=message if isinstance(message, str) else None,
            gap=None if isinstance(message, str) and message else "codex_error_text_unavailable",
        )
    if isinstance(event, str) and event in _LIFECYCLE:
        return _Evidence(
            _LIFECYCLE[event],
            native_id=_identifier(payload.get("turn_id")),
            output=_selected_fields(payload, "reason") or None,
        )
    if event in (
        "token_count",
        "thread_settings_applied",
        "reasoning_content_delta",
        "reasoning_raw_content_delta",
        "agent_reasoning",
        "agent_reasoning_raw_content",
    ):
        return None
    if event == "item_completed":
        item = payload.get("item")
        return (
            _completed_item(item, cwd)
            if isinstance(item, dict)
            else _missing("codex_completed_item_unavailable")
        )
    return _unsupported("unsupported_codex_event")


class CodexFollower:
    """Read only bounded increments of a single authorized V0.171 rollout."""

    def __init__(
        self, store: ReplayStore, session_id: str, codex_session_id: str, path: Path | None
    ) -> None:
        if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", codex_session_id):
            raise ReplayStoreError("provide the exact Codex thread UUID")
        self.store = store
        self.session_id = session_id
        self.codex_session_id = codex_session_id
        if path is None:
            try:
                path = find_live_codex_source(codex_session_id)
            except ValueError as exc:
                raise ReplayStoreError(str(exc)) from None
        expanded = path.expanduser()
        self.path = expanded.parent.resolve() / expanded.name
        if self.path.suffix != ".jsonl":
            raise ReplayStoreError("select the authorized, uncompressed Codex .jsonl rollout")
        self.root = store.get_project_root(session_id)
        if self.path.is_symlink() or self.path.resolve().is_relative_to(self.root):
            raise ReplayStoreError("use a Codex rollout outside the watched project")
        self.capture_limit = min(
            store.get_session(session_id).limits.max_text_field_bytes, 64 * 1024
        )
        self._header: tuple[tuple[int, int], int, str, Path] | None = None
        self._idle: tuple[tuple[int, ...], CodexCursor | None, CodexPoll] | None = None

    def _bind_header(self, handle: BinaryIO, key: tuple[int, int]) -> Path | None:
        # Verify metadata on growth without parsing its private configuration again.
        handle.seek(0)
        if self._header is not None and self._header[0] == key:
            _, size, digest, cwd = self._header
            if hashlib.sha256(handle.read(size)).hexdigest() == digest:
                return cwd
            handle.seek(0)
        first = handle.readline(MAX_LINE_BYTES + 1)
        if len(first) <= MAX_LINE_BYTES and not first.endswith(b"\n"):
            return None
        return self._validate_header(first, key)

    def _validate_header(self, first: bytes, key: tuple[int, int]) -> Path:
        header = _decode(first) if len(first) <= MAX_LINE_BYTES else None
        payload = header.get("payload") if header and header.get("type") == "session_meta" else None
        if not isinstance(payload, dict):
            raise ReplayStoreError(
                "unsupported Codex rollout: expected session_meta as first record"
            )
        if (
            payload.get("id") != self.codex_session_id
            or payload.get("session_id", self.codex_session_id) != self.codex_session_id
        ):
            raise ReplayStoreError("rollout does not belong to the selected Codex thread UUID")
        version = payload.get("cli_version")
        if not isinstance(version, str) or version not in LIVE_CODEX_VERSIONS:
            raise ReplayStoreError("unsupported live Codex rollout version")
        if payload.get("history_mode") != "paginated":
            raise ReplayStoreError("live Codex observation requires a paginated rollout")
        raw_cwd = payload.get("cwd")
        if not isinstance(raw_cwd, str) or not self._matches_project(raw_cwd):
            raise ReplayStoreError("Codex rollout project does not match the recording")
        cwd = Path(raw_cwd)
        self._header = key, len(first), hashlib.sha256(first).hexdigest(), cwd
        return cwd

    def _matches_project(self, cwd: str) -> bool:
        try:
            path = Path(cwd)
            return path.is_absolute() and path.resolve() == self.root
        except (OSError, RuntimeError, ValueError):
            return False

    def _record(
        self,
        evidence: _Evidence,
        cursor: CodexCursor,
        observed: datetime,
        *,
        value: dict[str, object] | None = None,
        raw: bytes = b"",
        boundary: str = "",
    ) -> ReplayRecord:
        source = value or {}
        source_time = _source_time(source)
        ordinal = _source_sequence(source)
        if ordinal is not None and ordinal > 2**63 - 1:
            ordinal = None
        payload = source.get("payload")
        event_turn = (
            _identifier(payload.get("turn_id"))
            if source.get("type") in ("event_msg", "token_usage_record")
            and isinstance(payload, dict)
            else None
        )
        kind = evidence.activity or evidence.gap or evidence.kind
        if boundary:
            identity = f"boundary:{cursor.generation}:{boundary}"
            offset = 0
        elif evidence.native_id:
            identity = f"native:{kind}:{evidence.native_id}"
            offset = 0
        else:
            identity = f"line:{hashlib.sha256(raw).hexdigest()}"
            offset = ordinal if ordinal is not None else cursor.offset
        source_identity = f"{CODEX_CURSOR_PREFIX}{self.codex_session_id}:{identity}"
        record_id = hashlib.sha256(f"{source_identity}:{offset}".encode()).hexdigest()

        def clean_text(text: str | None) -> tuple[str | None, list[str] | None, bool]:
            return (
                _clean_text(text, self.capture_limit) if text is not None else (None, None, False)
            )

        def clean_value(content: object) -> tuple[object, list[str] | None, bool]:
            if content is None:
                return None, None, False
            bounded, labels, truncated = _clean_value({"value": content}, self.capture_limit)
            if isinstance(bounded, dict) and "value" in bounded:
                bounded = bounded["value"]
            return bounded, labels, truncated

        prompt, prompt_labels, prompt_truncated = clean_text(evidence.prompt)
        patch, patch_labels, patch_truncated = clean_text(evidence.patch)
        tool_input, input_labels, input_truncated = clean_value(evidence.input)
        tool_output, output_labels, output_truncated = clean_value(evidence.output)
        labels = _merge_redaction_types(prompt_labels, patch_labels, input_labels, output_labels)
        truncated = prompt_truncated or patch_truncated or input_truncated or output_truncated
        tool_activity = evidence.kind in (RecordKind.PRE_TOOL, RecordKind.POST_TOOL)
        completeness = {
            RecordKind.GAP: Completeness.MISSING,
            RecordKind.UNSUPPORTED: Completeness.UNSUPPORTED,
        }.get(
            evidence.kind,
            Completeness.PARTIAL
            if truncated or evidence.gap or tool_activity
            else Completeness.COMPLETE,
        )
        return ReplayRecord(
            id=f"codex:{record_id}",
            session_id=self.session_id,
            sequence=1,  # Assigned inside the replay transaction.
            source_identity=source_identity,
            source_offset=cursor.offset,
            source_sequence=ordinal,
            record_type=evidence.kind,
            captured_at=source_time or observed,
            source_timestamp=source_time,
            timestamp_inferred=source_time is None,
            observed_at=observed,
            provenance=CODEX_ROLLOUT_PROVENANCE,
            codex_session_id=self.codex_session_id,
            codex_activity=evidence.activity,
            completeness=completeness,
            attribution_status=AttributionStatus.UNKNOWN
            if tool_activity
            else AttributionStatus.NOT_APPLICABLE,
            turn_id=event_turn or cursor.turn_id,
            source_item_id=evidence.native_id,
            prompt_id=evidence.native_id
            if evidence.activity == CodexActivity.USER_PROMPT
            else None,
            prompt_text=prompt,
            tool_use_id=evidence.call_id,
            tool_name=evidence.name,
            tool_input=tool_input,
            tool_response=tool_output,
            file_state="unknown" if tool_activity else None,
            edit_patch=patch,
            gap_reason=evidence.gap,
            partial=completeness != Completeness.COMPLETE,
            redaction_applied=bool(labels),
            redaction_types=labels,
            truncated=truncated,
        )

    def _observe_line(
        self,
        raw: bytes,
        cursor: CodexCursor,
        cwd: Path,
        observed: datetime,
    ) -> tuple[list[ReplayRecord], CodexCursor]:
        value = _decode(raw)
        if value is None:
            return [
                self._record(_missing("malformed_codex_jsonl"), cursor, observed, raw=raw)
            ], cursor
        payload = value.get("payload")
        kind = value.get("type")
        records = []
        if isinstance(payload, dict):
            thread = payload.get("thread_id")
            if kind == "event_msg" and isinstance(thread, str) and thread != self.codex_session_id:
                return [
                    self._record(
                        _missing("codex_event_thread_mismatch"),
                        cursor,
                        observed,
                        value=value,
                        raw=raw,
                    )
                ], cursor
            if kind == "session_meta" and cursor.offset != 0:
                raise ReplayStoreError("unexpected Codex session metadata within the rollout")
            if kind == "turn_context":
                turn_cwd = payload.get("cwd")
                if not isinstance(turn_cwd, str) or not self._matches_project(turn_cwd):
                    raise ReplayStoreError("Codex turn project does not match the recording")
            event = payload.get("type")
            turn_id = _identifier(payload.get("turn_id"))
            if kind == "event_msg" and event == "task_started" and turn_id != cursor.turn_id:
                if cursor.turn_id is not None:
                    prior = _missing(
                        "previous_codex_turn_has_no_terminal_record", native_id=cursor.turn_id
                    )
                    records.append(self._record(prior, cursor, observed, raw=raw))
                cursor = replace(cursor, turn_id=turn_id)
            elif kind == "turn_context":
                cursor = replace(cursor, turn_id=turn_id or cursor.turn_id)
        try:
            evidence = _normalize(value, cwd)
            if evidence is not None:
                records.append(self._record(evidence, cursor, observed, value=value, raw=raw))
                if (
                    evidence.activity
                    in (
                        CodexActivity.TURN_COMPLETED,
                        CodexActivity.TURN_INTERRUPTED,
                    )
                    and records[-1].turn_id == cursor.turn_id
                ):
                    cursor = replace(cursor, turn_id=None)
        except (ValueError, OverflowError, RecursionError):
            records.append(
                self._record(_missing("malformed_codex_evidence"), cursor, observed, raw=raw)
            )
        return records, cursor

    def _commit(
        self,
        previous: CodexCursor | None,
        cursor: CodexCursor,
        records: list[ReplayRecord],
        *,
        has_more: bool = False,
        partial_tail: bool = False,
    ) -> CodexPoll:
        result = self.store.commit_codex_batch(
            self.session_id,
            self.codex_session_id,
            previous=previous,
            updated=cursor,
            records=records,
        )
        if result is None:
            return CodexPoll(has_more=True)
        committed, cursor = result
        return CodexPoll(
            committed,
            cursor.offset,
            has_more and not cursor.exhausted,
            partial_tail,
            cursor.unavailable,
            cursor.exhausted,
        )

    def _unavailable(self, previous: CodexCursor | None, observed: datetime) -> CodexPoll:
        if previous is None or previous.unavailable:
            return CodexPoll(next_offset=previous.offset if previous else 0, unavailable=True)
        cursor = replace(previous, unavailable=True, outage=previous.outage + 1)
        record = self._record(
            _missing("codex_rollout_unavailable"),
            cursor,
            observed,
            boundary=f"unavailable:{cursor.outage}",
        )
        return self._commit(previous, cursor, [record])

    def poll(self, now: Callable[[], datetime] = lambda: datetime.now(UTC)) -> CodexPoll:
        if self.store.get_session(self.session_id).status != SessionStatus.ACTIVE:
            raise ReplayStoreError("replay session is stopped")
        previous = self.store.get_codex_cursor(self.session_id, self.codex_session_id)
        if previous is not None and previous.exhausted:
            return CodexPoll(next_offset=previous.offset, exhausted=True)
        observed = now()
        try:
            if self.path.is_symlink() or self.path.resolve().is_relative_to(self.root):
                raise ReplayStoreError("use a Codex rollout outside the watched project")
            flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
            fd = os.open(self.path, flags | getattr(os, "O_BINARY", 0))
        except (FileNotFoundError, PermissionError):
            return self._unavailable(previous, observed)
        with os.fdopen(fd, "rb") as handle:
            try:
                return self._read_increment(handle, previous, observed)
            except OSError as exc:
                if exc.errno not in {errno.ENOENT, errno.EACCES, errno.EIO, errno.ESTALE}:
                    raise
                return self._unavailable(previous, observed)

    def _read_increment(
        self,
        handle: BinaryIO,
        previous: CodexCursor | None,
        observed: datetime,
    ) -> CodexPoll:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ReplayStoreError("Codex rollout must be a regular file")
        key = info.st_dev, info.st_ino
        signature = (*key, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        if self._idle is not None and self._idle[:2] == (signature, previous):
            return self._idle[2]
        cwd = self._bind_header(handle, key)
        if cwd is None:
            result = self._unavailable(previous, observed)
            return replace(result, partial_tail=bool(info.st_size))
        records: list[ReplayRecord] = []
        cursor = previous or CodexCursor(*key)
        initial_tail = _tail(handle, cursor.offset)
        if previous is not None and (
            key != (cursor.device, cursor.inode)
            or info.st_size < cursor.offset
            or hashlib.sha256(initial_tail).hexdigest() != cursor.anchor
        ):
            cursor = CodexCursor(
                *key,
                generation=cursor.generation + 1,
                stored_bytes=cursor.stored_bytes,
                outage=cursor.outage,
            )
            records.append(
                self._record(
                    _missing("codex_rollout_rotated_or_truncated"),
                    cursor,
                    observed,
                    boundary="rotated",
                )
            )
            initial_tail = b""
        cursor = replace(cursor, unavailable=False)
        initial_offset = cursor.offset
        final_tail = initial_tail
        handle.seek(initial_offset)
        read_bytes = 0
        partial = False
        for _ in range(MAX_BATCH_LINES):
            if read_bytes and read_bytes + MAX_LINE_BYTES + 1 > MAX_BATCH_BYTES:
                break
            raw = handle.readline(MAX_LINE_BYTES + 1)
            if not raw:
                break
            read_bytes += len(raw)
            complete = raw.endswith(b"\n")
            oversized = len(raw) > MAX_LINE_BYTES
            if cursor.discarding_line:
                cursor = replace(cursor, discarding_line=not complete)
            elif oversized:
                records.append(
                    self._record(
                        _missing("codex_jsonl_line_exceeds_limit"),
                        cursor,
                        observed,
                        raw=raw,
                    )
                )
                cursor = replace(cursor, discarding_line=not complete)
            elif not complete:
                partial = True
                break
            else:
                additions, cursor = self._observe_line(raw, cursor, cwd, observed)
                records.extend(additions)
            final_tail = (
                (final_tail + raw)[-ANCHOR_BYTES:]
                if len(raw) < ANCHOR_BYTES
                else (raw[-ANCHOR_BYTES:])
            )
            cursor = replace(cursor, offset=cursor.offset + len(raw))
        has_more = not partial and cursor.offset < os.fstat(handle.fileno()).st_size
        # A rewrite while reading invalidates this batch. Retry from the durable cursor.
        if (
            os.fstat(handle.fileno()).st_size < cursor.offset
            or _tail(handle, initial_offset) != initial_tail
            or _tail(handle, cursor.offset) != final_tail
        ):
            return CodexPoll(has_more=True)
        cursor = replace(cursor, anchor=hashlib.sha256(final_tail).hexdigest())
        if cursor == previous and not records:
            result = CodexPoll(next_offset=cursor.offset, has_more=has_more, partial_tail=partial)
            if not has_more:
                self._idle = signature, previous, result
            return result
        return self._commit(previous, cursor, records, has_more=has_more, partial_tail=partial)


class ProjectCodexObserver:
    """Bounded passive discovery and round-robin following inside one project recording."""

    MAX_THREADS = 16
    DISCOVERY_INTERVAL = 0.75
    INGEST_INTERVAL = 0.25

    def __init__(self, store: ReplayStore, session_id: str, project: Path) -> None:
        self.store = store
        self.session_id = session_id
        self.project = project
        self.since_ms = int(datetime.now(UTC).timestamp() * 1000) - 60_000
        self.followers: dict[str, CodexFollower] = {}
        self.rejected: dict[str, Path] = {}
        self.next_discovery = self.next_ingest = 0.0
        self.discovery_error = False
        self.ingest_errors: set[str] = set()
        self.position = 0

    def tick(self, now: float) -> None:
        if now >= self.next_discovery:
            self.next_discovery = now + self.DISCOVERY_INTERVAL
            try:
                self._discover()
                self.discovery_error = False
            except (sqlite3.Error, OSError):
                if not self.discovery_error:
                    _LOG.warning("Codex discovery unavailable. Filesystem recording continues.")
                self.discovery_error = True
        if now < self.next_ingest or not self.followers:
            return
        self.next_ingest = now + self.INGEST_INTERVAL
        names = list(self.followers)
        start = self.position % len(names)
        for name in (names[start:] + names[:start])[:4]:
            try:
                self.followers[name].poll()
                self.ingest_errors.discard(name)
            except ReplayStoreError:
                _LOG.warning("Skipped a Codex rollout with incompatible metadata or binding.")
                self.rejected[name] = self.followers.pop(name).path
            except (OSError, sqlite3.Error):
                if name not in self.ingest_errors:
                    _LOG.warning("Codex activity temporarily unavailable. Retaining its cursor.")
                self.ingest_errors.add(name)
        self.position += 4

    def _discover(self) -> None:
        bound = self.store.codex_threads(self.session_id, limit=self.MAX_THREADS)
        sources = live_codex_sources(
            self.project,
            since_ms=self.since_ms,
            bound_ids=bound,
            limit=self.MAX_THREADS,
        )
        sources = dict(list(sources.items())[: self.MAX_THREADS])
        self.rejected = {
            name: path for name, path in self.rejected.items() if sources.get(name) == path
        }
        for name in tuple(self.followers):
            if name not in sources or sources[name] != self.followers[name].path:
                del self.followers[name]
                self.ingest_errors.discard(name)
        for name, path in sources.items():
            if name in self.followers or name in self.rejected:
                continue
            try:
                self.followers[name] = CodexFollower(self.store, self.session_id, name, path)
            except ReplayStoreError:
                self.rejected[name] = path
