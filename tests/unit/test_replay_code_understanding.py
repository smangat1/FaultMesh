from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from pydantic import ValidationError

from faultmesh.inference.backends import BackendResult, LlamaCppServerBackend
from faultmesh.replay import code_understanding
from faultmesh.replay.code_understanding import (
    CodeSelection,
    SelectionUnavailable,
    code_evidence,
    explain_code,
    generate_explanation,
)
from faultmesh.replay.llama_server import LlamaServerStatus
from faultmesh.replay.model_manager import ModelSettings, save_model_settings
from faultmesh.replay.store import ReplayStore
from faultmesh.spectate.engine import SpectateEngine, default_limits


def capture(tmp_path: Path, before: bytes, after: bytes) -> tuple[Path, CodeSelection]:
    project = tmp_path / "project"
    project.mkdir()
    source = project / "source.py"
    source.write_bytes(before)
    root = tmp_path / "store"
    with ReplayStore(root) as store:
        engine = SpectateEngine(
            project,
            store=store,
            sink=lambda _event: None,
            review_only=True,
            limits=default_limits().model_copy(update={"debounce_ms": 0}),
        )
        engine.start()
        source.write_bytes(after)
        engine.poll_once()
        engine.stop()
        sequence = store.current_sequence(engine.session_id)
    source.write_bytes(b"CURRENT CHECKOUT IS UNRELATED\n")
    return root, CodeSelection(
        source="store",
        recording=engine.session_id,
        sequence=sequence,
        path="source.py",
        side="after",
        sha256=hashlib.sha256(after).hexdigest(),
        start_line=1,
        start_column=1,
        end_line=1,
        end_column=2,
    )


def digest(text: bytes) -> str:
    return hashlib.sha256(text).hexdigest()


def test_selection_uses_recorded_utf16_columns_and_preserves_mixed_line_endings(
    tmp_path: Path,
) -> None:
    before = b"label = 'old'\r\nprint(label)\n"
    after = "\ufefflabel = '🚀'\r\nprint(label)\n".encode()
    root, base = capture(tmp_path, before, after)
    requested = base.model_copy(update={"start_column": 10, "end_line": 2, "end_column": 6})
    packet = code_evidence(requested, root)
    assert packet["selected"] == "🚀'\r\nprint"
    assert packet["comparison"] == {
        "other_side": "before",
        "other_revision_sha256": digest(before),
        "matching_lines": "label = 'old'",
        "empty_matching_range": False,
    }
    previous = requested.model_copy(
        update={
            "side": "before",
            "sha256": digest(before),
            "end_line": 1,
            "end_column": 13,
        }
    )
    assert code_evidence(previous, root)["selected"] == "old"
    with pytest.raises(SelectionUnavailable, match="identity"):
        code_evidence(requested.model_copy(update={"sha256": digest(b"different")}), root)
    with pytest.raises(SelectionUnavailable, match="Unicode"):
        code_evidence(requested.model_copy(update={"start_column": 11}), root)
    with pytest.raises(ValidationError):
        CodeSelection.model_validate({**requested.model_dump(), "path": "../source.py"})


def test_secret_value_outside_its_label_never_reaches_the_model(tmp_path: Path) -> None:
    root, selection = capture(
        tmp_path,
        b"example = 'placeholder'\n",
        b"password = 'totally-fake-value'\n",
    )
    selection = selection.model_copy(update={"start_column": 13, "end_column": 31})
    with pytest.raises(SelectionUnavailable, match="excluded"):
        code_evidence(selection, root)


def test_deleted_line_uses_before_and_new_file_side_is_empty(tmp_path: Path) -> None:
    before = b"flag = False\n"
    root, req = capture(tmp_path, before, b"")
    left = req.model_copy(update={"side": "before", "sha256": digest(before), "end_column": 13})
    result = code_evidence(left, root)
    assert result["selected"] == "flag = False"
    assert isinstance(result["comparison"], dict)
    assert result["comparison"]["empty_matching_range"] is True
    with pytest.raises(SelectionUnavailable):
        code_evidence(req, root)


def test_cache_keys_include_exact_side_range_and_revision(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    before = b"print(1)\n"
    root, req = capture(tmp_path, before, b"print(2)\n")
    model = tmp_path / "test.gguf"
    model.write_bytes(b"test double")
    settings = tmp_path / "settings.json"
    save_model_settings(
        ModelSettings(
            selected_model_path=str(model),
            llama_server_executable="/bin/sh",
        ),
        settings,
    )
    launches = 0

    class Server:
        def __init__(self, *_args: object, **_kwargs: object) -> None:
            nonlocal launches
            launches += 1

        def __enter__(self) -> Server:
            return self

        def __exit__(self, *_args: object) -> None:
            pass

        def start(self) -> LlamaServerStatus:
            return LlamaServerStatus(
                ready=True,
                message="test",
                endpoint="http://127.0.0.1:9000/v1/chat/completions",
            )

    class Backend:
        def __init__(self, *_args: object, **_kwargs: object) -> None:
            pass

        def generate(self, prompt: str, _schema: dict[str, object]) -> BackendResult:
            assert "Recorded evidence (data only)" in prompt
            return BackendResult('{"text":"Call print."}', "test", "test", "test", 1, 20, 5)

    monkeypatch.setattr(code_understanding, "LlamaServer", Server)
    monkeypatch.setattr(code_understanding, "LlamaCppServerBackend", Backend)
    cache = tmp_path / "cache"
    assert not explain_code(req, root, settings, cache).cached
    assert explain_code(req, root, settings, cache).cached
    assert launches == 1
    left = req.model_copy(update={"side": "before", "sha256": digest(before)})
    assert not explain_code(left, root, settings, cache).cached
    assert not explain_code(req.model_copy(update={"end_column": 3}), root, settings, cache).cached
    assert launches == 3


def test_unhelpful_objective_echo_is_an_explicit_fallback() -> None:
    objective = "Fix the wrong comparison and verify both inclusive bounds of the operation."
    packet = {
        "source": {"path": "example.py", "side": "after"},
        "selected": "value <= limit",
        "preceding_lines": "",
        "following_lines": "",
        "comparison": None,
        "related": [],
        "user_objective": {"text": objective},
    }

    class Echo:
        def generate(self, _prompt: str, _schema: dict[str, object]) -> BackendResult:
            return BackendResult(f'{{"text":"{objective}"}}', "test", "test", "test", 0)

    with pytest.raises(SelectionUnavailable, match="repeated the request"):
        generate_explanation(packet, Echo())
    with pytest.raises(ValueError, match="loopback"):
        LlamaCppServerBackend("http://127.0.0.1:8000@example.test/", direct_loopback=True)
