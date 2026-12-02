"""Bounded, non-executing capture of one explicitly selected project root."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from faultmesh.replay.models import (
    CapturedFile,
    CaptureFilePayload,
    CaptureLimits,
    SkippedPath,
    SkipReason,
    SnapshotManifest,
)
from faultmesh.replay.privacy import is_secret_like_path

IGNORED_DIRECTORIES = {
    ".codex",
    ".faultmesh",
    ".faultmesh-v1",
    ".git",
    ".gradle",
    ".hg",
    ".mypy_cache",
    ".next",
    ".nuxt",
    ".pytest_cache",
    ".ruff_cache",
    ".svn",
    ".tox",
    ".venv",
    ".yarn",
    "__pycache__",
    "bower_components",
    "build",
    "coverage",
    "dist",
    "dist-ssr",
    "htmlcov",
    "node_modules",
    "site-packages",
    "target",
    "vendor",
}
ARTIFACT_SUFFIXES = {
    ".a", ".class", ".dll", ".dylib", ".exe", ".jar", ".o", ".obj", ".pyc", ".pyo", ".so",
    ".swo", ".swp", ".tmp",
}
ARTIFACT_NAMES = {
    ".coverage", ".ds_store", "replay.sqlite3", "replay.sqlite3-shm",
    "replay.sqlite3-wal", "replay.sqlite3-journal",
}
CREDENTIAL_NAMES = {".git-credentials", ".netrc", ".npmrc", ".pypirc"}
_BINARY_CONTROLS = re.compile(rb"[\x00-\x08\x0e-\x1f\x7f]")
_CODEX_ROLLOUT = re.compile(
    r"rollout-.*-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl(?:\.zst)?"
)
_REPLAY_DOCUMENT = re.compile(
    rb'\A(?:\xef\xbb\xbf)?\s*\{\s*"schema_version"\s*:\s*"'
    rb'(?:replay-(?:capture|export|store|decision-receipt|codex-ingestion|live-context|record-page)'
    rb'|spectate)-'
)


def text_skip_reason(data: bytes) -> SkipReason | None:
    if _REPLAY_DOCUMENT.match(data):
        return SkipReason.IGNORED_ARTIFACT
    if _BINARY_CONTROLS.search(data):
        return SkipReason.BINARY
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return SkipReason.NON_UTF8
    return None


@lru_cache(maxsize=16_384)
def file_skip_reason(relative: str) -> SkipReason | None:
    path = Path(relative)
    if any(part.lower() in IGNORED_DIRECTORIES for part in path.parts[:-1]):
        return SkipReason.IGNORED_DIRECTORY
    if is_secret_like_path(relative) or path.name.lower() in CREDENTIAL_NAMES:
        return SkipReason.SECRET_LIKE_NAME
    if (
        path.name.lower() in ARTIFACT_NAMES
        or path.suffix.lower() in ARTIFACT_SUFFIXES
        or _CODEX_ROLLOUT.fullmatch(path.name.lower())
        or path.name.endswith("~")
    ):
        return SkipReason.IGNORED_ARTIFACT
    return None


def is_replay_store(path: Path) -> bool:
    return (path / "replay.sqlite3").is_file() and (path / "objects").is_dir()


@dataclass(frozen=True)
class CapturedSnapshot:
    manifest: SnapshotManifest
    payloads: list[CaptureFilePayload]


def root_identity(root: Path) -> str:
    return hashlib.sha256(os.fsencode(root.resolve(strict=True))).hexdigest()


def _open_project_file(root: Path, relative: str, flags: int) -> int:
    parts = relative.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ValueError("unsafe project-relative path")
    if os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW"):
        directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        parent = os.open(root, directory_flags)
        try:
            for part in parts[:-1]:
                child = os.open(part, directory_flags, dir_fd=parent)
                os.close(parent)
                parent = child
            return os.open(parts[-1], flags | os.O_NOFOLLOW, dir_fd=parent)
        finally:
            os.close(parent)
    path = root.joinpath(*parts)
    if any(candidate.is_symlink() for candidate in (path, *path.parents) if candidate != root):
        raise OSError("symlink")
    if path.resolve(strict=True) != path:
        raise OSError("unsafe path")
    return os.open(path, flags)


def read_stable_file(
    root: Path, relative: str, max_bytes: int
) -> tuple[bytes, os.stat_result] | str:
    """Read a bounded regular file once and reject changes during the read."""
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        descriptor = _open_project_file(root, relative, flags)
    except OSError as exc:
        return type(exc).__name__
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode):
            return "not_regular_file"
        if before.st_size > max_bytes:
            return "file_too_large"
        chunks: list[bytes] = []
        remaining = max_bytes + 1
        while remaining > 0:
            chunk = os.read(descriptor, min(65_536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
        after = os.fstat(descriptor)
        before_key = (before.st_size, before.st_mtime_ns, before.st_ctime_ns)
        after_key = (after.st_size, after.st_mtime_ns, after.st_ctime_ns)
        if before_key != after_key:
            return "changed_during_read"
        if len(data) > max_bytes:
            return "file_too_large"
        return data, after
    except OSError as exc:
        return type(exc).__name__
    finally:
        os.close(descriptor)


def capture_file_payload(
    relative: str, data: bytes, mtime_ns: int, *, digest: str | None = None
) -> CaptureFilePayload:
    return CaptureFilePayload(
        path=relative,
        content_sha256=digest or hashlib.sha256(data).hexdigest(),
        size=len(data),
        mtime_ns=mtime_ns,
        content_base64=base64.b64encode(data).decode("ascii"),
    )


def _manifest_id(files: list[CapturedFile], skipped: list[SkippedPath], partial: bool) -> str:
    value = {
        "files": [item.model_dump(mode="json") for item in files],
        "partial": partial,
        "skipped": [item.model_dump(mode="json") for item in skipped],
    }
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return f"manifest:{hashlib.sha256(encoded).hexdigest()}"


def snapshot_from_payloads(
    payloads: list[CaptureFilePayload], skipped: list[SkippedPath], partial: bool
) -> CapturedSnapshot:
    payloads.sort(key=lambda item: item.path)
    skipped.sort(key=lambda item: (item.path, str(item.reason)))
    files = [
        CapturedFile(
            path=item.path,
            content_sha256=item.content_sha256,
            size=item.size,
            mtime_ns=item.mtime_ns,
        )
        for item in payloads
    ]
    manifest = SnapshotManifest(
        id=_manifest_id(files, skipped, partial),
        files=files,
        skipped=skipped,
        partial=partial,
    )
    return CapturedSnapshot(manifest=manifest, payloads=payloads)


def capture_snapshot(root: Path | str, limits: CaptureLimits | None = None) -> CapturedSnapshot:
    selected = Path(root).resolve(strict=True)
    if not selected.is_dir():
        raise ValueError("selected replay root must be a directory")
    active_limits = limits or CaptureLimits()
    payloads: list[CaptureFilePayload] = []
    skipped: list[SkippedPath] = []
    total_bytes = 0
    partial = False

    def record_walk_error(error: OSError) -> None:
        nonlocal partial
        path = Path(error.filename) if error.filename else selected
        skipped.append(
            SkippedPath(
                path=path.relative_to(selected).as_posix(),
                reason=SkipReason.READ_ERROR,
                detail=type(error).__name__,
            )
        )
        partial = True

    for current, dirs, names in os.walk(
        selected, topdown=True, onerror=record_walk_error, followlinks=False
    ):
        current_path = Path(current)
        kept: list[str] = []
        in_store = is_replay_store(current_path)
        for name in sorted(dirs):
            path = current_path / name
            relative = path.relative_to(selected).as_posix()
            if path.is_symlink():
                skipped.append(SkippedPath(path=relative, reason=SkipReason.SYMLINK))
            elif is_secret_like_path(relative):
                skipped.append(SkippedPath(path=relative, reason=SkipReason.SECRET_LIKE_NAME))
            elif (
                name.lower() in IGNORED_DIRECTORIES
                or (in_store and name == "objects")
                or is_replay_store(path)
            ):
                skipped.append(SkippedPath(path=relative, reason=SkipReason.IGNORED_DIRECTORY))
            else:
                kept.append(name)
        dirs[:] = kept

        for name in sorted(names):
            path = current_path / name
            relative = path.relative_to(selected).as_posix()
            if path.is_symlink():
                skipped.append(SkippedPath(path=relative, reason=SkipReason.SYMLINK))
                continue
            if (skip_reason := file_skip_reason(relative)) is not None:
                skipped.append(SkippedPath(path=relative, reason=skip_reason))
                continue
            if len(payloads) >= active_limits.max_files:
                skipped.append(SkippedPath(path=relative, reason=SkipReason.FILE_LIMIT))
                partial = True
                continue
            result = read_stable_file(selected, relative, active_limits.max_file_bytes)
            if isinstance(result, str):
                reason = {
                    "changed_during_read": SkipReason.CHANGED_DURING_READ,
                    "file_too_large": SkipReason.FILE_TOO_LARGE,
                }.get(result, SkipReason.READ_ERROR)
                skipped.append(SkippedPath(path=relative, reason=reason, detail=result))
                partial = True
                continue
            data, details = result
            if (skip_reason := text_skip_reason(data)) is not None:
                skipped.append(SkippedPath(path=relative, reason=skip_reason))
                partial = partial or skip_reason != SkipReason.IGNORED_ARTIFACT
                continue
            if total_bytes + len(data) > active_limits.max_snapshot_bytes:
                skipped.append(SkippedPath(path=relative, reason=SkipReason.SNAPSHOT_LIMIT))
                partial = True
                continue
            payloads.append(capture_file_payload(relative, data, details.st_mtime_ns))
            total_bytes += len(data)

    return snapshot_from_payloads(payloads, skipped, partial)
