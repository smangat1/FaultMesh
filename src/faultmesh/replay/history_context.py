"""Shared best-effort handling for Codex-injected user context blocks."""

from __future__ import annotations

import re

_INJECTED_CONTEXT_BLOCK = re.compile(
    r"<(environment_context|user_instructions)>.*?</\1>",
    re.DOTALL,
)
_REQUEST_HEADING = re.compile(r"^[ \t]*#{0,6}[ \t]*My request:[ \t]*$", re.I | re.M)
_ATTACHMENT_LINE = re.compile(
    r"^(?:#{0,6}\s*Files (?:pasted|mentioned|attached)\b|Pasted text contains\b|"
    r"!?\[(?:File|Image|Attachment)\b|<(?:file|image|attachment)\b|"
    r"[-*]?\s*!?\[[^\]]*\]\(<?/(?:Users|private/var|var/folders|tmp|home)/|"
    r'[-*]?\s*["`]?/?(?:Users|private/var|var/folders|tmp|home)/)',
    re.I,
)


def strip_injected_context(text: str) -> tuple[str | None, bool]:
    """Remove recognized injected blocks while preserving any real user text."""
    stripped, count = _INJECTED_CONTEXT_BLOCK.subn("", text)
    if count == 0:
        return text, False
    prompt = stripped.strip()
    return (prompt or None), True


def prompt_title_line(text: str) -> str:
    """Derive a navigation label while retaining full prompt text as evidence."""
    for line in _REQUEST_HEADING.split(text)[-1].splitlines():
        candidate = line.strip()
        if candidate and not _ATTACHMENT_LINE.match(candidate):
            return re.sub(r"^#{1,6}\s+", "", candidate)
    return "User prompt"
