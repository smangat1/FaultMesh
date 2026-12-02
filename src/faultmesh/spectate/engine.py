"""Bounded, polling-based observation of stable UTF-8 file versions."""

from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import signal
import sqlite3
import stat
import sys
import threading
import time
import uuid
from collections import deque
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from itertools import islice
from pathlib import Path

from faultmesh.replay.capture import (
    IGNORED_DIRECTORIES,
    capture_file_payload,
    file_skip_reason,
    is_replay_store,
    read_stable_file,
    snapshot_from_payloads,
    text_skip_reason,
)
from faultmesh.replay.codex_live import ProjectCodexObserver
from faultmesh.replay.models import (
    CaptureFilePayload,
    CaptureLimits,
    ReplayRecord,
    SkippedPath,
    SkipReason,
)
from faultmesh.replay.privacy import SECRET_LIKE_PATH_PATTERNS
from faultmesh.replay.store import ReplayStore, ReplayStoreError
from faultmesh.replay.views import unified_diff_lines
from faultmesh.spectate.models import EVENT_ADAPTER, SCHEMA_VERSION, IgnoreSummary, Limits
from faultmesh.structure.index import index_python_bytes
from faultmesh.structure.models import FileNode, SkipRecord, StructureIndex, SymbolNode
from faultmesh.structure.relationships import build_relationships_from_sources

_PERMANENT_READS = {
    "max_file_bytes", "max_snapshot_bytes", "max_files",
    "binary", "non_utf8", "ignored_artifact", "not_regular_file",
}
_HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


class SpectateError(RuntimeError):
    """A safe, user-facing watcher setup error."""


@contextmanager
def _watch_lock(store: ReplayStore | None, project: Path) -> Iterator[None]:
    if store is None:
        yield
        return
    locks = store.root / ".watch-locks"
    locks.mkdir(exist_ok=True)
    key = hashlib.sha256(os.fsencode(project)).hexdigest()
    with (locks / key).open("a+b") as handle:
        try:
            if sys.platform == "win32":
                import msvcrt

                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise SpectateError("project is already watched in this replay store") from exc
        yield


@dataclass(frozen=True)
class StatKey:
    device: int
    inode: int
    size: int
    mtime_ns: int
    ctime_ns: int
    links: int

    @classmethod
    def from_stat(cls, value: os.stat_result) -> StatKey:
        return cls(
            value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns,
            value.st_ctime_ns, value.st_nlink,
        )


@dataclass(frozen=True)
class ReadResult:
    key: StatKey
    data: bytes


@dataclass
class FileState:
    path: str
    stat_key: StatKey
    data: bytes
    text: str | None
    sha256: str
    file_node: FileNode
    symbols: list[SymbolNode]
    last_good_symbols: list[SymbolNode]
    last_good_data: bytes | None
    last_good_sha256: str | None
    parsed: bool = False


@dataclass(frozen=True)
class ObservedChange:
    kind: str
    path: str
    previous: FileState | None
    current: FileState | None
    from_path: str | None = None


@dataclass(frozen=True)
class ScanIssue:
    reason: str
    operation: str
    path: str | None
    recoverable: bool = True

    def covers(self, path: str) -> bool:
        return self.path in (None, ".", path) or (
            self.operation == "scan_directory" and path.startswith(f"{self.path}/")
        )


@dataclass
class ScanResult:
    files: dict[str, StatKey] = field(default_factory=dict)
    skips: list[SkipRecord] = field(default_factory=list)
    issues: list[ScanIssue] = field(default_factory=list)
    omitted_count: int = 0
    omitted_paths: list[str] = field(default_factory=list)

    def unavailable(self, path: str) -> bool:
        return any(issue.covers(path) for issue in self.issues)


@dataclass
class PendingChange:
    marker: StatKey | None
    since: float
    prior_unknown: bool = False


def default_limits() -> Limits:
    return Limits(
        max_files=2_000,
        max_file_bytes=512 * 1024,
        max_diff_lines=2_000,
        max_events_per_second=200,
        max_line_length=20_000,
        max_stdout_line_bytes=1024 * 1024,
        debounce_ms=250,
        poll_ms=100,
    )


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _line_count(data: bytes) -> int:
    return len(data.splitlines())


def _relative_inside(root: Path, path: Path) -> str | None:
    try:
        resolved = path.resolve(strict=True)
        return resolved.relative_to(root).as_posix()
    except (FileNotFoundError, OSError, ValueError):
        return None


def _file_snapshot(state: FileState) -> dict[str, object]:
    return {
        "id": state.file_node.id,
        "path": state.path,
        "content_sha256": state.sha256,
        "line_count": state.file_node.line_count,
        "parse_ok": state.file_node.parse_error is None if state.parsed else None,
        "parse_error": state.file_node.parse_error,
    }


def _changed_ranges(
    before: str | None, after: str | None
) -> tuple[list[dict[str, int]], list[tuple[int, int]], list[tuple[int, int]]]:
    old_lines = before.splitlines(keepends=True) if before is not None else []
    new_lines = after.splitlines(keepends=True) if after is not None else []
    public: list[dict[str, int]] = []
    old_ranges: list[tuple[int, int]] = []
    new_ranges: list[tuple[int, int]] = []
    for tag, old_start, old_end, new_start, new_end in difflib.SequenceMatcher(
        None, old_lines, new_lines
    ).get_opcodes():
        if tag == "equal":
            continue
        if old_end > old_start:
            old_ranges.append((old_start + 1, old_end))
        if new_end > new_start:
            new_range = (new_start + 1, new_end)
            new_ranges.append(new_range)
            public.append({"start_line": new_range[0], "end_line": new_range[1]})
        else:
            anchor = max(1, min(new_start + 1, max(1, len(new_lines))))
            public.append({"start_line": anchor, "end_line": anchor})
    return public, old_ranges, new_ranges


def _overlaps(symbol: SymbolNode, ranges: Sequence[tuple[int, int]]) -> bool:
    return any(start <= symbol.end_line and end >= symbol.start_line for start, end in ranges)


def _diff_hunks(
    before: str | None,
    after: str | None,
    before_path: str,
    after_path: str,
    max_lines: int,
) -> tuple[str, list[dict[str, object]], bool]:
    lines = list(islice(unified_diff_lines(before, after, before_path, after_path), max_lines + 1))
    truncated = len(lines) > max_lines
    kept = lines[:max_lines]
    hunks: list[dict[str, object]] = []
    current: dict[str, object] | None = None
    display_lines = [line.removesuffix("\n") for line in kept]
    for line in display_lines:
        match = _HUNK.match(line)
        if match is not None:
            current = {
                "old_start": int(match[1]),
                "old_count": int(match[2] or "1"),
                "new_start": int(match[3]),
                "new_count": int(match[4] or "1"),
                "lines": [],
            }
            hunks.append(current)
        elif current is not None:
            hunk_lines = current["lines"]
            assert isinstance(hunk_lines, list)
            hunk_lines.append(line)
    return "\n".join(display_lines), hunks, truncated


class SpectateEngine:
    """Observe one resolved root and emit ordered `spectate-1.1` facts."""

    def __init__(
        self,
        root: Path,
        *,
        limits: Limits | None = None,
        sink: Callable[[dict[str, object]], None] | None = None,
        evidence_hashes: Mapping[str, Collection[str]] | None = None,
        clock: Callable[[], float] = time.monotonic,
        sleeper: Callable[[float], None] = time.sleep,
        store: ReplayStore | None = None,
        python_structure: bool = False,
        observe_codex: bool = True,
        resume_recording: str | None = None,
        new_recording: bool = False,
        review_only: bool = False,
    ) -> None:
        if root.is_symlink():
            raise SpectateError("watch root must not be a symlink")
        try:
            resolved = root.resolve(strict=True)
        except (FileNotFoundError, OSError) as exc:
            raise SpectateError(f"watch root is unavailable: {root}") from exc
        if not resolved.is_dir():
            raise SpectateError(f"watch root is not a directory: {resolved}")
        self.root = resolved
        root_details = self.root.stat()
        self.root_identity = (root_details.st_dev, root_details.st_ino)
        self.limits = limits or default_limits()
        self.sink = sink or (lambda _record: None)
        self.evidence_hashes = {
            path: set(hashes) for path, hashes in (evidence_hashes or {}).items()
        }
        self.clock = clock
        self.sleeper = sleeper
        self.session_id = str(uuid.uuid4())
        self.sequence = 0
        self.states: dict[str, FileState] = {}
        self.store = store
        self.observe_codex = observe_codex
        self.review_only = review_only
        self.new_recording = new_recording
        self.resume_recording = False
        if resume_recording is not None:
            if new_recording:
                raise SpectateError("choose a new recording or provide a recording to resume")
            self._resume(resume_recording)
        self.python_structure = python_structure
        self.recording: ReplayRecord | None = None
        self.retry_after: dict[str, float] = {}
        self.scan_issues: set[ScanIssue] = set()
        self.pending: dict[str, PendingChange] = {}
        self.blocked: dict[str, StatKey | None] = {}
        self.blocked_reasons: dict[str, str] = {}
        self.started = False
        self.ended = False
        self._last_omitted_count = 0
        self._recorded_skips: list[SkippedPath] = []
        self._recorded_partial = False
        self._event_times: deque[float] = deque()

    def _resume(self, session_id: str) -> None:
        if self.store is None or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", session_id):
            raise SpectateError("provide a valid recording ID from this project's watcher")
        try:
            session = self.store.get_session(session_id)
        except KeyError:
            raise SpectateError("recording not found in the selected store") from None
        if self.store.get_project_root(session_id) != self.root:
            raise SpectateError("recording does not belong to the selected project")
        self.session_id = session_id
        self.resume_recording = True
        self.limits = self.limits.model_copy(update={
            key: getattr(session.limits, key) for key in (
                "max_files", "max_file_bytes", "max_snapshot_bytes", "max_store_bytes",
            )
        })

    def _emit(self, event: str, **payload: object) -> bool:
        now = self.clock()
        while self._event_times and now - self._event_times[0] >= 1.0:
            self._event_times.popleft()
        if len(self._event_times) >= self.limits.max_events_per_second:
            wait = max(0.0, 1.0 - (now - self._event_times[0]))
            self.sleeper(wait)
            now = self.clock()
            while self._event_times and now - self._event_times[0] >= 1.0:
                self._event_times.popleft()
        candidate: dict[str, object] = {
            "schema_version": SCHEMA_VERSION,
            "session_id": self.session_id,
            "sequence": self.sequence + 1,
            "emitted_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "event": event,
            **payload,
        }
        validated = EVENT_ADAPTER.validate_python(candidate)
        record = validated.model_dump(mode="json")
        size = len(json.dumps(record, separators=(",", ":")).encode("utf-8"))
        if size > self.limits.max_stdout_line_bytes:
            if event in {"session_started", "watch_error"}:
                raise SpectateError(f"max stdout line size is too small for {event}")
            self._emit(
                "watch_error",
                reason="max_stdout_line_bytes",
                operation=f"emit_{event}",
                path=payload.get("path"),
                recoverable=True,
                skipped_count=1,
            )
            return False
        self.sequence += 1
        self._event_times.append(now)
        self.sink(record)
        return True

    def _watch_error(
        self,
        reason: str,
        operation: str,
        *,
        path: str | None = None,
        recoverable: bool = True,
        skipped_count: int = 0,
    ) -> None:
        if self.store is not None and self.recording is not None:
            self.store.append_gap(
                self.session_id,
                source_identity=f"watch-gap:{self.sequence + 1}",
                source_offset=0,
                reason=f"{operation}: {reason}" + (f" ({path})" if path else ""),
                provenance="filesystem_observation",
            )
        self._emit(
            "watch_error",
            reason=reason,
            operation=operation,
            path=path,
            recoverable=recoverable,
            skipped_count=skipped_count,
        )

    def _scan(self) -> ScanResult:
        result = ScanResult()
        try:
            root_stat = self.root.lstat()
        except FileNotFoundError:
            reason = "deleted"
            try:
                with os.scandir(self.root.parent) as siblings:
                    for sibling in siblings:
                        try:
                            details = sibling.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        if (details.st_dev, details.st_ino) == self.root_identity:
                            reason = "renamed"
                            break
            except OSError:
                pass
            raise SpectateError(f"root_missing:{reason}") from None
        except PermissionError:
            raise SpectateError("root_missing:permission_denied") from None
        except OSError:
            raise SpectateError("root_missing:unmounted") from None
        if not stat.S_ISDIR(root_stat.st_mode) or (
            root_stat.st_dev, root_stat.st_ino
        ) != self.root_identity:
            raise SpectateError("root_missing:renamed")

        stack = [self.root]
        new_candidates: dict[str, StatKey] = {}
        tracked = self.states.keys() | self.blocked.keys()
        while stack:
            current = stack.pop()
            current_relative = current.relative_to(self.root).as_posix()
            prefix = "" if current_relative == "." else f"{current_relative}/"
            try:
                if current.resolve(strict=True) != current:
                    result.issues.append(ScanIssue("symlink", "scan_directory", current_relative))
                    continue
                with os.scandir(current) as directory:
                    entries = sorted(directory, key=lambda item: item.name)
            except OSError as exc:
                reason = "permission_denied" if isinstance(exc, PermissionError) else "unreadable"
                result.issues.append(ScanIssue(reason, "scan_directory", current_relative))
                continue
            directories: list[Path] = []
            for entry in entries:
                relative = prefix + entry.name
                if file_skip_reason(relative) is not None:
                    continue
                try:
                    if entry.is_symlink():
                        if relative in tracked or any(
                            item.startswith(f"{relative}/") for item in tracked
                        ):
                            result.issues.append(ScanIssue("symlink", "scan_directory", relative))
                        if entry.name.endswith(".py"):
                            result.skips.append(
                                SkipRecord(path=relative, reason="symlink_file", count=1)
                            )
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        if entry.name.lower() in IGNORED_DIRECTORIES:
                            continue
                        path = current / entry.name
                        if self.store is not None and path == self.store.root:
                            continue
                        if (path / ".git").is_file() or is_replay_store(path):
                            continue
                        if entry.name == "objects" and is_replay_store(current):
                            continue
                        directories.append(path)
                        continue
                    details = entry.stat(follow_symlinks=False)
                    if not stat.S_ISREG(details.st_mode):
                        continue
                except FileNotFoundError:
                    if relative in tracked:
                        result.issues.append(ScanIssue("vanished_during_scan", "stat", relative))
                    continue
                except OSError:
                    result.issues.append(ScanIssue("unreadable", "stat", relative))
                    continue
                key = StatKey.from_stat(details)
                if relative in tracked:
                    result.files[relative] = key
                elif len(new_candidates) < self.limits.max_files:
                    new_candidates[relative] = key
                else:
                    result.omitted_count += 1
            stack.extend(reversed(directories))

        occupied = len(tracked & result.files.keys())
        if result.issues:
            occupied += sum(result.unavailable(path) for path in tracked - result.files.keys())
        capacity = max(0, self.limits.max_files - occupied)
        for index, (new_path, key) in enumerate(new_candidates.items()):
            if index < capacity:
                result.files[new_path] = key
            else:
                result.omitted_paths.append(new_path)
                result.omitted_count += 1
        result.files = dict(sorted(result.files.items()))
        return result

    def _stable_read(self, relative: str, expected: StatKey) -> ReadResult:
        result = read_stable_file(self.root, relative, self.limits.max_file_bytes)
        if isinstance(result, str):
            reason = {
                "file_too_large": "max_file_bytes",
                "changed_during_read": "unstable_write",
                "FileNotFoundError": "unstable_write",
                "PermissionError": "permission_denied",
                "not_regular_file": "not_regular_file",
            }.get(result, "unreadable")
            raise SpectateError(reason)
        data, details = result
        key = StatKey.from_stat(details)
        if key != expected:
            raise SpectateError("unstable_write")
        if (skip_reason := text_skip_reason(data)) is not None:
            raise SpectateError(str(skip_reason))
        return ReadResult(key, data)

    def _state_from_read(
        self, relative: str, read: ReadResult, previous: FileState | None = None
    ) -> FileState:
        text = read.data.decode("utf-8")
        if not self.python_structure or Path(relative).suffix.lower() != ".py":
            digest = _sha256(read.data)
            return FileState(
                relative, read.key, read.data, text, digest,
                FileNode(
                    id=f"file:{relative}", path=relative, module="", content_sha256=digest,
                    line_count=_line_count(read.data), is_test=False,
                ),
                [], [], None, None,
            )
        file_node, parsed_symbols, _error = index_python_bytes(relative, read.data)
        if file_node.parse_error is None:
            symbols = parsed_symbols
            last_good = parsed_symbols
            last_good_data: bytes | None = read.data
            last_good_sha256: str | None = file_node.content_sha256
        elif previous is not None and previous.last_good_data is not None:
            _last_good_file, symbols, _last_good_error = index_python_bytes(
                relative, previous.last_good_data
            )
            last_good = previous.last_good_symbols
            if relative != previous.path:
                last_good = symbols
            last_good_data = previous.last_good_data
            last_good_sha256 = previous.last_good_sha256
        else:
            symbols = []
            last_good = []
            last_good_data = None
            last_good_sha256 = None
        return FileState(
            path=relative,
            stat_key=read.key,
            data=read.data,
            text=text,
            sha256=file_node.content_sha256,
            file_node=file_node,
            symbols=symbols,
            last_good_symbols=last_good,
            last_good_data=last_good_data,
            last_good_sha256=last_good_sha256,
            parsed=True,
        )

    def _emit_relationship_update(self) -> None:
        if not self.python_structure:
            return
        files: list[FileNode] = []
        symbols: list[SymbolNode] = []
        sources: dict[str, bytes] = {}
        stale_paths: list[dict[str, str]] = []
        partial_reasons: set[str] = set()
        if self._last_omitted_count:
            partial_reasons.add("max_files")
        partial_reasons.update(
            f"read_skipped:{reason}" for reason in self.blocked_reasons.values()
        )
        for path in sorted(self.states):
            state = self.states[path]
            if not state.parsed:
                continue
            relationship_file = state.file_node
            relationship_source = state.data
            if state.file_node.parse_error is not None:
                if state.last_good_data is None or state.last_good_sha256 is None:
                    partial_reasons.add("parse_error_without_last_good")
                else:
                    relationship_file = state.file_node.model_copy(
                        update={
                            "content_sha256": state.last_good_sha256,
                            "parse_error": None,
                        }
                    )
                    relationship_source = state.last_good_data
                    stale_paths.append(
                        {
                            "path": path,
                            "last_good_sha256": state.last_good_sha256,
                            "current_sha256": state.sha256,
                        }
                    )
                    partial_reasons.add("stale_paths")
            files.append(relationship_file)
            symbols.extend(state.symbols)
            sources[path] = relationship_source
        index = StructureIndex(
            files=files,
            symbols=symbols,
            skips=[],
            parse_errors=[],
        )
        relationships = build_relationships_from_sources(index, sources)
        self._emit(
            "relationship_update",
            edges=relationships.edges,
            unresolved=relationships.unresolved,
            external_modules=relationships.external_modules,
            stale_paths=stale_paths,
            complete=not partial_reasons,
            partial_reasons=sorted(partial_reasons),
        )

    def _skips(self, scan: ScanResult) -> tuple[list[SkippedPath], bool]:
        skips = [
            SkippedPath(path=issue.path or ".", reason=SkipReason.READ_ERROR, detail=issue.reason)
            for issue in scan.issues
        ]
        skips.extend(
            SkippedPath(path=path, reason=SkipReason.FILE_LIMIT)
            for path in scan.omitted_paths
        )
        skips.extend(
            SkippedPath(path=path, reason=reason)
            for path, reason in self.blocked_reasons.items()
            if reason != SkipReason.IGNORED_ARTIFACT or path in self.states
        )
        skips.sort(key=lambda item: (item.path, str(item.reason), item.detail or ""))
        partial = bool(scan.omitted_count) or any(
            item.reason != SkipReason.IGNORED_ARTIFACT for item in skips
        )
        return skips, partial

    def _block(self, path: str, marker: StatKey, reason: str, operation: str) -> None:
        previous_reason = self.blocked_reasons.get(path)
        self.blocked[path] = marker
        self.blocked_reasons[path] = reason
        self.retry_after[path] = self.clock() + max(0.25, self.limits.debounce_ms / 1000)
        self.pending.pop(path, None)
        if reason != previous_reason and reason != "ignored_artifact":
            self._watch_error(reason, operation, path=path, skipped_count=1)

    def _unblock(self, path: str) -> None:
        self.pending.pop(path, None)
        self.blocked.pop(path, None)
        self.blocked_reasons.pop(path, None)
        self.retry_after.pop(path, None)

    def start(self) -> None:
        if self.started:
            raise SpectateError("watch session already started")
        self.started = True
        self._emit(
            "session_started",
            root_display_name=self.root.name,
            limits=self.limits,
            ignore=IgnoreSummary(
                ignored_parts=sorted(IGNORED_DIRECTORIES),
                secret_patterns=list(SECRET_LIKE_PATH_PATTERNS),
                python_only=False,
            ),
            replay_session_id=self.session_id if self.store is not None else None,
            diff_base="previous stable snapshot",
            tests_rerun=False,
        )
        scan = self._scan()
        self.scan_issues = set(scan.issues)
        for issue in scan.issues:
            self._watch_error(issue.reason, issue.operation, path=issue.path)
        if scan.omitted_count:
            self._watch_error("max_files", "initial_scan", skipped_count=scan.omitted_count)
        self._last_omitted_count = scan.omitted_count
        total_bytes = 0
        for relative, key in scan.files.items():
            try:
                read = self._stable_read(relative, key)
                if total_bytes + len(read.data) > self.limits.max_snapshot_bytes:
                    raise SpectateError("max_snapshot_bytes")
                self.states[relative] = self._state_from_read(relative, read)
                total_bytes += len(read.data)
            except SpectateError as exc:
                self._block(relative, key, str(exc), "initial_read")

        if self.store is not None:
            skips, partial = self._skips(scan)
            observed_at = datetime.now(UTC)
            snapshot = snapshot_from_payloads(
                [self._payload(state) for state in self.states.values()], skips, partial,
            )
            if self.resume_recording:
                self.recording = self.store.resume_watch(self.session_id, self.root, snapshot)
            else:
                self.store.create_session(
                    self.root, codex_version="faultmesh-live", session_id=self.session_id,
                    limits=CaptureLimits(
                        max_files=self.limits.max_files,
                        max_file_bytes=self.limits.max_file_bytes,
                        max_snapshot_bytes=self.limits.max_snapshot_bytes,
                        max_store_bytes=self.limits.max_store_bytes,
                    ),
                    initial_snapshot=snapshot,
                    observed_at=observed_at,
                )
                self.recording = self.store.list_records(self.session_id)[0]
            self._recorded_skips, self._recorded_partial = skips, partial

        if self.review_only:
            self._emit(
                "initial_snapshot", files=[], structure={"files": [], "symbols": [], "skips": []}
            )
            return
        files = [self.states[path].file_node for path in sorted(self.states)]
        symbols = [
            symbol
            for path in sorted(self.states)
            for symbol in sorted(
                self.states[path].symbols, key=lambda item: (item.start_line, item.id)
            )
        ]
        if not self._emit(
            "initial_snapshot",
            files=[_file_snapshot(self.states[path]) for path in sorted(self.states)],
            structure={"files": files, "symbols": symbols, "skips": scan.skips},
        ):
            self._emit(
                "initial_snapshot", files=[], structure={"files": [], "symbols": [], "skips": []}
            )
        self._emit_relationship_update()

    @staticmethod
    def _payload(state: FileState) -> CaptureFilePayload:
        return capture_file_payload(
            state.path, state.data, state.stat_key.mtime_ns, digest=state.sha256,
        )

    def _persist_changes(
        self,
        scan: ScanResult,
        changes: list[ObservedChange],
        updates: list[FileState],
        observed_at: datetime,
    ) -> str | None:
        if self.store is None or self.recording is None:
            return None
        skips, partial = self._skips(scan)
        if not updates and not changes and (
            skips == self._recorded_skips and partial == self._recorded_partial
        ):
            return None
        base_manifest_id = self.recording.manifest_id
        assert base_manifest_id is not None
        self.recording = self.store.add_observed_checkpoint(
            self.session_id,
            base_manifest_id=base_manifest_id,
            files=[self._payload(state) for state in updates],
            removed_paths=[
                change.from_path or change.path for change in changes
                if change.kind in {"deleted", "renamed"}
            ],
            skipped=skips,
            partial=partial,
            observed_at=observed_at,
            renames={change.path: change.from_path for change in changes if change.from_path},
            observed_paths=sorted(
                {change.path for change in changes}
                | {change.from_path for change in changes if change.from_path}
            ),
        )
        self._recorded_skips, self._recorded_partial = skips, partial
        return self.recording.id

    def _source_reason(self, state: FileState) -> str | None:
        if state.text is None:
            return "non_utf8"
        if any(len(line) > self.limits.max_line_length for line in state.text.splitlines()):
            return "max_line_length"
        return None

    def _symbol_delta(
        self, previous: FileState | None, current: FileState | None
    ) -> tuple[list[str], list[str], list[str]]:
        before = {item.id: item for item in previous.symbols} if previous else {}
        after = {item.id: item for item in current.symbols} if current else {}
        added = sorted(after.keys() - before.keys())
        removed = sorted(before.keys() - after.keys())
        modified = sorted(
            identity
            for identity in before.keys() & after.keys()
            if before[identity].content_sha256 != after[identity].content_sha256
        )
        return added, modified, removed

    def _emit_change(
        self, change: ObservedChange, observed_at: datetime, replay_record_id: str | None
    ) -> None:
        if self.review_only:
            return
        kind, path = change.kind, change.path
        previous, current = change.previous, change.current
        before_text = previous.text if previous else ""
        after_text = current.text if current else ""
        source_reason = self._source_reason(current) if current is not None else None
        prior_reason = self._source_reason(previous) if previous is not None else None
        diff_reason = source_reason or prior_reason
        if not diff_reason and sum(
            state.file_node.line_count for state in (previous, current) if state is not None
        ) > max(10_000, self.limits.max_diff_lines):
            diff_reason = "max_diff_lines"

        public_ranges, old_ranges, new_ranges = _changed_ranges(
            before_text, after_text
        ) if diff_reason is None else ([], [], [])
        affected = {
            symbol.id
            for symbol in (previous.symbols if previous else [])
            if _overlaps(symbol, old_ranges) or kind == "deleted"
        }
        if current is not None:
            affected.update(
                symbol.id for symbol in current.symbols if _overlaps(symbol, new_ranges)
            )
        parse_error = current.file_node.parse_error if current else None
        parsed = current.parsed if current else bool(previous and previous.parsed)
        parse_ok = parse_error is None if parsed else None
        identity = replay_record_id or f"{self.session_id}:{self.sequence + 1}"
        event_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{identity}:{path}"))
        self._emit(
            "file_changed",
            path=path,
            kind=kind,
            from_path=change.from_path,
            to_path=path if kind == "renamed" else None,
            previous_sha256=previous.sha256 if previous else None,
            new_sha256=current.sha256 if current else None,
            line_count=current.file_node.line_count if current else None,
            changed_line_ranges=public_ranges,
            affected_file_ids=[f"file:{path}"],
            affected_symbol_ids=sorted(affected),
            parse_ok=parse_ok,
            parse_error=parse_error,
            event_id=event_id,
            observed_at=observed_at.isoformat(),
            replay_record_id=replay_record_id,
        )
        if current is not None:
            self._emit(
                "source",
                path=path,
                sha256=current.sha256,
                text=current.text if source_reason is None else None,
                complete=source_reason is None,
                skipped_reason=source_reason,
            )
        diff_text, hunks, truncated = ("", [], False) if diff_reason else _diff_hunks(
            before_text, after_text, change.from_path or path, path, self.limits.max_diff_lines,
        )
        self._emit(
            "diff",
            path=path,
            base="previous stable snapshot",
            base_sha256=previous.sha256 if previous else None,
            new_sha256=current.sha256 if current else None,
            hunks=hunks,
            text=diff_text,
            truncated=truncated or diff_reason == "max_diff_lines",
            skipped_reason=diff_reason or ("max_diff_lines" if truncated else None),
        )
        added, modified, removed = self._symbol_delta(previous, current)
        self._emit(
            "structure_update",
            path=path,
            file=current.file_node if current else None,
            symbols=current.symbols if current else [],
            added_symbol_ids=added,
            modified_symbol_ids=modified,
            removed_symbol_ids=removed,
            changed_node_ids=sorted({f"file:{path}", *affected, *added, *modified, *removed}),
            kept_last_good_symbols=bool(current and parse_error and current.symbols),
            parse_ok=parse_ok,
            parse_error=parse_error,
        )
        if current is not None:
            for evidence_hash in sorted(self.evidence_hashes.get(path, set())):
                if evidence_hash != current.sha256:
                    self._emit(
                        "evidence_stale",
                        path=path,
                        evidence_content_sha256=evidence_hash,
                        new_content_sha256=current.sha256,
                        rule="containing file content_sha256",
                    )

    def _process_ready(self, ready: set[str], scan: ScanResult) -> bool:
        deleted = {path for path in ready if path in self.states and path not in scan.files}
        original_bytes = sum(len(state.data) for state in self.states.values())
        total_bytes = original_bytes - sum(len(self.states[path].data) for path in deleted)
        original_count = len(self.states)
        file_count = original_count - len(deleted)
        reads: dict[str, ReadResult] = {}
        evidence_changed = False
        for path in sorted(ready):
            marker = scan.files.get(path)
            if marker is None:
                evidence_changed |= path in self.blocked
                continue
            try:
                read = self._stable_read(path, marker)
                previous = self.states.get(path)
                if previous is None and file_count >= self.limits.max_files:
                    raise SpectateError("max_files")
                previous_size = len(previous.data) if previous else 0
                proposed_bytes = total_bytes + len(read.data) - previous_size
                if proposed_bytes > self.limits.max_snapshot_bytes:
                    raise SpectateError("max_snapshot_bytes")
                total_bytes = proposed_bytes
                file_count += int(previous is None)
                reads[path] = read
            except SpectateError as exc:
                evidence_changed |= self.blocked_reasons.get(path) != str(exc)
                self._block(path, marker, str(exc), "stable_read")

        # Require a matching single-link filesystem identity and the same bytes.
        # Matching content alone cannot distinguish a copy plus deletion.
        new_paths = reads.keys() - self.states.keys()
        candidates: dict[tuple[int, int], str] = {
            (reads[path].key.device, reads[path].key.inode): path
            for path in new_paths if reads[path].key.links == 1
        }
        changes: list[ObservedChange] = []
        updates: list[FileState] = []
        for old_path in sorted(deleted):
            previous = self.states.pop(old_path)
            self._unblock(old_path)
            key = previous.stat_key
            new_path = candidates.get((key.device, key.inode)) if key.links == 1 else None
            if new_path is None or previous.data != reads[new_path].data:
                changes.append(ObservedChange("deleted", old_path, previous, None))
                continue
            candidates.pop((key.device, key.inode))
            current = self._state_from_read(new_path, reads.pop(new_path), previous)
            self.states[new_path] = current
            self._unblock(new_path)
            updates.append(current)
            changes.append(ObservedChange("renamed", new_path, previous, current, old_path))

        for path in ready - scan.files.keys() - deleted:
            self._unblock(path)
        for path, read in reads.items():
            previous_state = self.states.get(path)
            was_unavailable = path in self.blocked or self.pending[path].prior_unknown
            self._unblock(path)
            evidence_changed |= was_unavailable
            if previous_state is not None and read.data == previous_state.data:
                previous_state.stat_key = read.key
                continue
            current = self._state_from_read(path, read, previous_state)
            self.states[path] = current
            updates.append(current)
            if previous_state is not None or not was_unavailable:
                changes.append(ObservedChange(
                    "created" if previous_state is None else "modified",
                    path, previous_state, current,
                ))

        for path, reason in self.blocked_reasons.items():
            if (reason == "max_snapshot_bytes" and total_bytes < original_bytes) or (
                reason == "max_files" and file_count < original_count
            ):
                self.blocked[path] = None
        observed_at = datetime.now(UTC)
        replay_record_id = self._persist_changes(scan, changes, updates, observed_at)
        for change in changes:
            self._emit_change(change, observed_at, replay_record_id)
        return bool(changes or evidence_changed)

    def poll_once(self, now: float | None = None) -> bool:
        if not self.started or self.ended:
            raise SpectateError("watch session is not active")
        observed_at = self.clock() if now is None else now
        try:
            scan = self._scan()
        except SpectateError as exc:
            value = str(exc)
            if value.startswith("root_missing:"):
                reason = value.split(":", 1)[1]
                self._watch_error(f"root_{reason}", "scan_root", recoverable=False)
                self._emit("root_missing", reason=reason)
                self.stop(f"root_{reason}")
                return False
            raise
        issues = set(scan.issues)
        for issue in scan.issues:
            if issue not in self.scan_issues:
                self._watch_error(issue.reason, issue.operation, path=issue.path)
        previous_issues = self.scan_issues
        issues_changed = issues != previous_issues
        self.scan_issues = issues
        previous_omitted = self._last_omitted_count
        omitted_count_changed = scan.omitted_count != previous_omitted
        if scan.omitted_count and omitted_count_changed:
            self._watch_error("max_files", "poll_scan", skipped_count=scan.omitted_count)
        self._last_omitted_count = scan.omitted_count

        all_paths = set(self.states) | set(scan.files) | set(self.blocked)
        changed: dict[str, StatKey | None] = {}
        for path in all_paths:
            if scan.issues and scan.unavailable(path):
                continue
            current = scan.files.get(path)
            previous = self.states.get(path)
            if path in self.blocked:
                if current is not None and self.blocked[path] == current:
                    if self.blocked_reasons[path] in _PERMANENT_READS:
                        continue
                    if observed_at < self.retry_after[path]:
                        continue
                changed[path] = current
            elif previous is None or current is None or previous.stat_key != current:
                changed[path] = current
        for path in set(self.pending) - set(changed):
            self.pending.pop(path, None)
        for path, marker in changed.items():
            candidate = self.pending.get(path)
            if candidate is None or candidate.marker != marker:
                prior_unknown = (candidate is not None and candidate.prior_unknown) or (
                    path not in self.states and (
                        previous_omitted > 0 or any(issue.covers(path) for issue in previous_issues)
                    )
                )
                self.pending[path] = PendingChange(marker, observed_at, prior_unknown)
        quiet_seconds = self.limits.debounce_ms / 1000
        ready = {
            path
            for path, candidate in self.pending.items()
            if observed_at - candidate.since >= quiet_seconds
        }
        if ready:
            changed_any = self._process_ready(ready, scan)
        else:
            self._persist_changes(scan, [], [], datetime.now(UTC))
            changed_any = False
        if changed_any or omitted_count_changed or issues_changed:
            self._emit_relationship_update()
        return True

    def stop(self, reason: str = "stopped") -> None:
        if not self.started or self.ended:
            return
        self.ended = True
        try:
            if self.pending:
                self._watch_error(
                    "unsettled_changes_at_shutdown", "stop", skipped_count=len(self.pending)
                )
        finally:
            if self.store is not None and self.recording is not None:
                self.store.stop_session(self.session_id)
        if self.sequence:
            self._emit("session_ended", reason=reason)

    def run(self, stop_event: threading.Event) -> None:
        with _watch_lock(self.store, self.root):
            if (
                self.store is not None and self.observe_codex
                and not self.new_recording and not self.resume_recording
                and (previous := self.store.find_codex_watch(self.root)) is not None
            ):
                self._resume(previous)
            self._run(stop_event)

    def _run(self, stop_event: threading.Event) -> None:
        try:
            self.start()
            observer = (
                ProjectCodexObserver(self.store, self.session_id, self.root)
                if self.store is not None and self.observe_codex else None
            )
            interval = self.limits.poll_ms / 1000
            idle_interval = max(interval, min(0.4, 4 * interval))
            quiet_since = self.clock()
            while not stop_event.wait(
                idle_interval if self.clock() - quiet_since >= 1 else interval
            ):
                sequence = self.sequence
                if not self.poll_once():
                    return
                if observer is not None:
                    observer.tick(self.clock())
                if self.sequence != sequence or self.pending:
                    quiet_since = self.clock()
        except (OSError, ReplayStoreError, sqlite3.Error):
            try:
                self._watch_error("recording_unavailable", "record", recoverable=False)
            except (OSError, ReplayStoreError, sqlite3.Error):
                self._emit(
                    "watch_error", reason="recording_unavailable", operation="record",
                    recoverable=False, skipped_count=0,
                )
            raise
        finally:
            self.stop("stdin_closed_or_signal" if stop_event.is_set() else "stopped")


def stdout_sink(record: dict[str, object]) -> None:
    sys.stdout.write(json.dumps(record, separators=(",", ":"), ensure_ascii=False) + "\n")
    sys.stdout.flush()


def run_until_stdin_close_or_signal(engine: SpectateEngine) -> None:
    stop_event = threading.Event()

    def monitor_stdin() -> None:
        try:
            while os.read(sys.stdin.fileno(), 4096):
                pass
        except (AttributeError, OSError, ValueError):
            pass
        stop_event.set()

    monitor = threading.Thread(target=monitor_stdin, name="faultmesh-spectate-stdin", daemon=True)
    monitor.start()
    old_term = signal.getsignal(signal.SIGTERM)
    old_int = signal.getsignal(signal.SIGINT)
    signal.signal(signal.SIGTERM, lambda _number, _frame: stop_event.set())
    signal.signal(signal.SIGINT, lambda _number, _frame: stop_event.set())
    try:
        engine.run(stop_event)
    finally:
        signal.signal(signal.SIGTERM, old_term)
        signal.signal(signal.SIGINT, old_int)
