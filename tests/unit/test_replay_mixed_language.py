from __future__ import annotations

import hashlib
from pathlib import Path
from unittest.mock import patch

from faultmesh.replay.models import CaptureLimits
from faultmesh.replay.store import ReplayStore
from faultmesh.replay.views import export_session, load_export, select_export_checkpoint


def test_real_mixed_language_files_round_trip_without_ast(tmp_path: Path) -> None:
    root = tmp_path / "project"
    sources = {
        "client/main.ts": 'export const message = "café 🙂";\r\n'.encode(),
        "server/main.ts": b"export const message = 'server';\n",
        "client/view.js": b"export default 1;\n",
        "py/main.py": b"not valid Python !\n",
        "Main.java": b"class Main {}",
        "main.cpp": b"int main() {}\n",
        "main.rs": b"fn main() {}\n",
        "main.go": b"package main\n",
        "config.json": b'{"value": 1}\n',
        "config.toml": b"value = 1\n",
        "docs/README.md": "# 日本語\n".encode(),
        "Makefile": b"all:\n\t@echo build\n",
        "empty": b"",
    }
    for path, data in sources.items():
        file = root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(data)

    store_root = root / "custom-replay-store"
    with (
        patch("faultmesh.replay.store.index_python_bytes", side_effect=AssertionError),
        patch("faultmesh.replay.views.index_python_bytes", side_effect=AssertionError),
        ReplayStore(store_root) as store,
    ):
        session = store.create_session(root, codex_version="codex-cli test")
        initial = store.list_records(session.id)[0]
        assert initial.manifest_id is not None
        manifest = store.get_manifest(initial.manifest_id)
        assert {item.path for item in manifest.files} == set(sources)
        for item in manifest.files:
            data = (root / item.path).read_bytes()
            assert item.content_sha256 == hashlib.sha256(data).hexdigest()
            assert item.size == len(data)
            assert item.parse_ok is None
            assert store.get_content(item.content_sha256) == data

        new_source = 'export const message = "überarbeitet";\r\n'.encode()
        (root / "client/main.ts").write_bytes(new_source)
        (root / "server/main.ts").unlink()
        (root / "NEW").write_bytes(b"")
        checkpoint = store.capture_checkpoint(session.id)
        exported = export_session(store, session.id)
        export_path = tmp_path / "review.json"
        export_path.write_text(exported.model_dump_json(), encoding="utf-8")

    (root / "client/main.ts").write_bytes(b"current checkout decoy")
    loaded = load_export(export_path)
    before = select_export_checkpoint(loaded, initial.sequence)
    after = select_export_checkpoint(loaded, checkpoint.sequence)

    assert {item.path: item.text.encode() for item in before.files} == sources
    expected_after = sources | {"client/main.ts": new_source, "NEW": b""}
    del expected_after["server/main.ts"]
    assert {item.path: item.text.encode() for item in after.files} == expected_after
    assert {item.path: item.change for item in after.changed_files} == {
        "client/main.ts": "modified", "server/main.ts": "deleted", "NEW": "added",
    }
    assert after.changed_symbols == []


def test_a_file_skipped_at_a_checkpoint_is_not_a_deletion(tmp_path: Path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    path = root / "small.js"
    path.write_bytes(b"1234")
    with ReplayStore(tmp_path / "store") as store:
        session = store.create_session(
            root, codex_version="codex-cli test", limits=CaptureLimits(max_file_bytes=4)
        )
        path.write_bytes(b"12345")
        store.capture_checkpoint(session.id)
        path.write_bytes(b"1234")
        store.capture_checkpoint(session.id)
        entries = export_session(store, session.id).timeline

    assert entries[1].completeness == "partial"
    assert entries[1].changed_files == []
    assert entries[2].changed_files == []
