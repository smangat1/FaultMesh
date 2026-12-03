"""Typer command-line interface."""

from __future__ import annotations

import json
import shlex
import shutil
import sqlite3
import sys
import tempfile
import time
from pathlib import Path
from typing import Annotated, cast

import typer
from pydantic import ValidationError

from faultmesh import __version__
from faultmesh.analysis import ProjectAnalyzer
from faultmesh.api import AnalysisOptions, analyze_repository, reproduce_incident
from faultmesh.config import FaultMeshConfig
from faultmesh.evidence import EvidenceStore
from faultmesh.inference.backends import (
    InferenceBackend,
    LlamaCppCliBackend,
    LlamaCppServerBackend,
)
from faultmesh.project_runner import (
    ReplayComparison,
    RunOutcome,
    export_run,
    get_test_case,
    replay_failed_test,
    run_project_tests,
)
from faultmesh.project_runner.replay import open_run_store
from faultmesh.replay.adapter import capture_hook_event
from faultmesh.replay.chapters import ChapterProposalBatch
from faultmesh.replay.claims import ClaimBatch
from faultmesh.replay.code_understanding import (
    CodeSelection,
    SelectionUnavailable,
    contextual_question,
    explain_code,
)
from faultmesh.replay.codex_live import CodexFollower
from faultmesh.replay.evaluation import EvaluationInput, EvaluationReport, evaluate_file
from faultmesh.replay.history_discovery import (
    HistoryTool,
    HistoryWatcher,
    default_codex_catalog_path,
    default_codex_thread_history_path,
    discover_history,
)
from faultmesh.replay.history_import import import_history_session
from faultmesh.replay.history_prompts import list_history_prompts
from faultmesh.replay.history_search import refresh_history_search_index, search_history
from faultmesh.replay.ingest import ingest_jsonl
from faultmesh.replay.live_context import live_context
from faultmesh.replay.live_review import live_changes, live_file, live_prompt_anchors
from faultmesh.replay.llama_server import LlamaServer
from faultmesh.replay.model_manager import (
    MODEL_REGISTRY,
    default_model_dir,
    download_model,
    load_model_settings,
    model_download_error,
    model_status,
    save_model_settings,
)
from faultmesh.replay.models import (
    AgentDecision,
    CaptureEnvelope,
    DecisionCategory,
    ReplayExport,
    SessionStatus,
)
from faultmesh.replay.narration import (
    MODEL_PRESETS,
    LocalNarrationWorker,
    ReplayNarrationExport,
    inventory_local_models,
    load_replay_document,
)
from faultmesh.replay.narration_runner import (
    PersistentNarrationCache,
    build_staged_baseline,
    explain_step_on_demand,
    run_narration,
    run_staged_narration,
    session_content_hash,
    summarize_selection_on_demand,
)
from faultmesh.replay.revert_plan import build_revert_plan
from faultmesh.replay.store import ReplayStore, ReplayStoreError, default_replay_root
from faultmesh.replay.thread_history_import import thread_history_smoke_summary
from faultmesh.replay.views import (
    export_session,
    load_export,
    select_checkpoint,
    select_export_checkpoint,
    timeline,
)
from faultmesh.spectate.engine import (
    SpectateEngine,
    SpectateError,
    default_limits,
    run_until_stdin_close_or_signal,
    stdout_sink,
)
from faultmesh.structure import build_structure_export, load_structure_export, load_v2_export
from faultmesh.telemetry import configure_json_logging

app = typer.Typer(
    no_args_is_help=True,
    help="Evidence-driven, offline-first bug discovery and reproduction for Python.",
)


@app.command()
def analyze(
    repository: Annotated[Path, typer.Argument(exists=True, file_okay=False, resolve_path=True)],
    model: Annotated[str | None, typer.Option(help="llama-server, llama-cli, or heuristic")] = None,
    focus: Annotated[Path | None, typer.Option(help="Project-relative path to inspect")] = None,
    allow_local_execution: Annotated[
        bool,
        typer.Option(
            "--allow-local-execution",
            help="UNSAFE: execute this trusted repository in a host subprocess instead of Docker.",
        ),
    ] = False,
    llama_endpoint: Annotated[str | None, typer.Option()] = None,
    llama_model: Annotated[str | None, typer.Option()] = None,
    model_path: Annotated[Path | None, typer.Option()] = None,
    json_logs: Annotated[
        bool, typer.Option("--json-logs", help="Emit structured progress events to stderr.")
    ] = False,
) -> None:
    """Analyze a repository and persist evidence plus verified incident artifacts."""
    if json_logs:
        configure_json_logging()
    try:
        summary = analyze_repository(
            repository,
            AnalysisOptions(
                focus=focus,
                model=model,
                allow_local_execution=allow_local_execution,
                llama_endpoint=llama_endpoint,
                llama_model=llama_model,
                model_path=model_path,
            ),
        )
    except Exception as exc:
        typer.secho(f"FaultMesh analysis failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=1) from exc
    typer.echo(
        json.dumps(
            {
                "investigation_id": summary.investigation_id,
                "indexed_functions": len(summary.project_index.functions),
                "hypotheses": summary.hypothesis_ids,
                "incidents": [incident.id for incident in summary.incidents],
                "evidence_database": str(summary.evidence_database),
                "sandbox": summary.sandbox,
                "model_calls": len(summary.inference),
            },
            indent=2,
        )
    )


@app.command("inspect")
def inspect_repository(
    repository: Annotated[Path, typer.Argument(exists=True, file_okay=False, resolve_path=True)],
    focus: Annotated[Path | None, typer.Option()] = None,
) -> None:
    """Print the non-executing AST index as JSON."""
    index = ProjectAnalyzer().analyze(repository, focus=focus)
    typer.echo(index.model_dump_json(indent=2))


@app.command()
def reproduce(
    incident_id: Annotated[str, typer.Argument()],
    repository: Annotated[
        Path, typer.Option(exists=True, file_okay=False, resolve_path=True)
    ] = Path("."),
    allow_local_execution: Annotated[bool, typer.Option("--allow-local-execution")] = False,
) -> None:
    """Replay a saved concrete counterexample."""
    try:
        result = reproduce_incident(
            repository, incident_id, allow_local_execution=allow_local_execution
        )
    except Exception as exc:
        typer.secho(f"FaultMesh replay failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=1) from exc
    typer.echo(result.model_dump_json(indent=2))
    if result.reproduction_rate < 1.0 or result.fingerprint_matched is False:
        raise typer.Exit(code=2)


@app.command()
def report(
    incident_id: Annotated[str, typer.Argument()],
    repository: Annotated[
        Path, typer.Option(exists=True, file_okay=False, resolve_path=True)
    ] = Path("."),
    format: Annotated[str, typer.Option(help="markdown or json")] = "markdown",
) -> None:
    """Print a persisted incident report."""
    config = FaultMeshConfig.load(repository)
    with EvidenceStore(repository / config.artifact_directory / "evidence.sqlite3") as store:
        incident = store.get_incident(incident_id)
    if not incident.artifacts:
        raise typer.BadParameter("incident has no report artifacts")
    if format == "markdown":
        typer.echo(Path(incident.artifacts.markdown_report).read_text(encoding="utf-8"))
    elif format == "json":
        typer.echo(Path(incident.artifacts.incident_json).read_text(encoding="utf-8"))
    else:
        raise typer.BadParameter("format must be 'markdown' or 'json'")


@app.command("run-tests")
def run_tests(
    config: Annotated[Path, typer.Argument(exists=True, dir_okay=False, resolve_path=True)],
    observe: Annotated[
        bool, typer.Option("--observe", help="Record per-test executed source evidence.")
    ] = False,
) -> None:
    """Run an existing pytest suite in its configured Docker environment."""
    try:
        result = run_project_tests(config, observe=observe)
    except Exception as exc:
        typer.secho(f"FaultMesh test run failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(result.model_dump_json(indent=2))
    if result.outcome == RunOutcome.FAILED:
        raise typer.Exit(code=1)
    if result.outcome != RunOutcome.PASSED:
        raise typer.Exit(code=2)


@app.command("test-run")
def test_run(
    run_id: Annotated[str, typer.Argument()],
    config: Annotated[Path, typer.Option(exists=True, dir_okay=False, resolve_path=True)],
) -> None:
    """Print one durable project test run without executing it again."""
    try:
        with open_run_store(config) as store:
            result = store.get(run_id)
    except Exception as exc:
        typer.secho(f"FaultMesh run lookup failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(result.model_dump_json(indent=2))


@app.command("test-cases")
def test_cases(
    run_id: Annotated[str, typer.Argument()],
    config: Annotated[Path, typer.Option(exists=True, dir_okay=False, resolve_path=True)],
) -> None:
    """List exact pytest node IDs stored for one run."""
    try:
        with open_run_store(config) as store:
            cases = store.list_tests(run_id)
    except Exception as exc:
        typer.secho(f"FaultMesh test list failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            [
                {
                    "node_id": case.node_id,
                    "outcome": case.outcome.value,
                    "failure_fingerprint": case.failure_fingerprint,
                    "observation_status": (
                        case.observation.status.value if case.observation is not None else None
                    ),
                }
                for case in cases
            ],
            indent=2,
            sort_keys=True,
        )
    )


@app.command("test-evidence")
def test_evidence(
    run_id: Annotated[str, typer.Argument()],
    node_id: Annotated[str, typer.Argument()],
    config: Annotated[Path, typer.Option(exists=True, dir_okay=False, resolve_path=True)],
) -> None:
    """Print one test's failure and observed source evidence without executing it."""
    try:
        case = get_test_case(config, run_id, node_id)
    except Exception as exc:
        typer.secho(f"FaultMesh evidence lookup failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(case.model_dump_json(indent=2))


@app.command("export-run")
def export_test_run(
    run_id: Annotated[str, typer.Argument()],
    config: Annotated[Path, typer.Option(exists=True, dir_okay=False, resolve_path=True)],
) -> None:
    """Print deterministic versioned JSON for a future read-only adapter."""
    try:
        exported = export_run(config, run_id)
    except Exception as exc:
        typer.secho(f"FaultMesh export failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(json.dumps(exported.model_dump(mode="json"), indent=2, sort_keys=True))


@app.command("replay-test")
def replay_test(
    run_id: Annotated[str, typer.Argument()],
    node_id: Annotated[str, typer.Argument()],
    config: Annotated[Path, typer.Option(exists=True, dir_okay=False, resolve_path=True)],
) -> None:
    """Rerun exactly one recorded failed pytest node in the original image."""
    try:
        replayed = replay_failed_test(config, run_id, node_id)
    except Exception as exc:
        typer.secho(f"FaultMesh test replay failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(replayed.model_dump_json(indent=2))
    comparison = replayed.replay.comparison if replayed.replay is not None else None
    if comparison == ReplayComparison.SAME_FAILURE:
        return
    if comparison in {
        ReplayComparison.DIFFERENT_FAILURE,
        ReplayComparison.PASSED_ON_REPLAY,
    }:
        raise typer.Exit(code=1)
    raise typer.Exit(code=2)


@app.command("structure")
def structure_command(
    project: Annotated[Path, typer.Argument(exists=True, file_okay=False, resolve_path=True)],
    base: Annotated[str, typer.Option(help="Git base revision.")] = "HEAD",
    head: Annotated[str, typer.Option(help="Git head revision or worktree.")] = "worktree",
    out: Annotated[Path | None, typer.Option(help="Write schema 3.0 JSON to this file.")] = None,
    coverage: Annotated[
        Path | None,
        typer.Option(
            exists=True,
            dir_okay=False,
            resolve_path=True,
            help="Optional schema 2.0 RunEvidenceExport coverage overlay.",
        ),
    ] = None,
) -> None:
    """Build a non-executing project structure and Git-change export."""
    try:
        v2 = load_v2_export(coverage) if coverage is not None else None
        exported = build_structure_export(project, base=base, head=head, coverage=v2)
    except Exception as exc:
        typer.secho(f"FaultMesh structure failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    serialized = json.dumps(exported.model_dump(mode="json"), indent=2, sort_keys=True) + "\n"
    if out is None:
        typer.echo(serialized, nl=False)
        return
    if out.exists() and out.is_dir():
        raise typer.BadParameter("--out must be a file path")
    out.write_text(serialized, encoding="utf-8")
    typer.echo(
        json.dumps(
            {"content_sha256": exported.envelope.content_sha256, **exported.counts.model_dump()},
            sort_keys=True,
        )
    )


@app.command("structure-summary")
def structure_summary(
    export_file: Annotated[Path, typer.Argument(exists=True, dir_okay=False, resolve_path=True)],
) -> None:
    """Read a schema 3.0 export and print counts without touching its project."""
    try:
        exported = load_structure_export(export_file)
    except Exception as exc:
        typer.secho(f"FaultMesh structure summary failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            {"content_sha256": exported.envelope.content_sha256, **exported.counts.model_dump()},
            sort_keys=True,
        )
    )


def _replay_store_path(value: Path | None) -> Path:
    return value.expanduser().resolve() if value is not None else default_replay_root()


@app.command("observe-codex")
def observe_codex(
    session_id: Annotated[str, typer.Argument(help="Active FaultMesh recording ID.")],
    codex_session_id: Annotated[str, typer.Argument(help="Exact Codex thread UUID.")],
    rollout: Annotated[
        Path | None, typer.Option(help="Override the exact-ID lookup in the Codex sessions folder.")
    ] = None,
    store: Annotated[Path | None, typer.Option(help="Replay store used by the watcher.")] = None,
    once: Annotated[bool, typer.Option(help="Drain complete records and exit.")] = False,
    poll_ms: Annotated[int, typer.Option(min=50, max=10_000)] = 250,
) -> None:
    """Persist public Codex activity alongside an active project's file observations."""
    try:
        with ReplayStore(_replay_store_path(store), existing_only=True) as replay_store:
            follower = CodexFollower(replay_store, session_id, codex_session_id, rollout)
            last_status = None
            while True:
                result = follower.poll()
                status = (result.partial_tail, result.unavailable, result.exhausted)
                receipt = {
                    "schema_version": "replay-codex-ingestion-1.0",
                    "session_id": session_id,
                    "codex_session_id": codex_session_id,
                    "committed": result.committed,
                    "next_offset": result.next_offset,
                    "partial_tail": result.partial_tail,
                    "source_unavailable": result.unavailable,
                    "storage_limit_reached": result.exhausted,
                }
                if result.committed or status != last_status:
                    typer.echo(json.dumps(receipt))
                if result.unavailable and result.next_offset == 0:
                    raise ReplayStoreError("rollout unavailable; check --rollout and file access")
                if result.exhausted or (once and not result.has_more):
                    return
                last_status = status
                if not result.has_more:
                    time.sleep(poll_ms / 1000)
    except KeyboardInterrupt:
        return
    except KeyError:
        typer.echo("Codex observation failed. Recording not found; check SESSION_ID and --store.",
                   err=True)
        raise typer.Exit(code=2) from None
    except ReplayStoreError as exc:
        typer.echo(f"Codex observation failed. {exc}", err=True)
        raise typer.Exit(code=2) from None
    except (OSError, sqlite3.Error):
        typer.echo("Codex observation failed. Check rollout access and replay store availability.",
                   err=True)
        raise typer.Exit(code=2) from None


@app.command("log-decision")
def log_decision(
    session_id: Annotated[str, typer.Argument(help="Active recording ID from the watcher.")],
    objective: Annotated[str, typer.Argument(help="Intended action or objective.")],
    category: Annotated[DecisionCategory, typer.Option()] = DecisionCategory.IMPLEMENTATION,
    rationale: Annotated[str | None, typer.Option(help="Brief stated rationale.")] = None,
    alternative: Annotated[
        list[str] | None, typer.Option(help="Repeat for each alternative.")
    ] = None,
    expected_outcome: Annotated[str | None, typer.Option()] = None,
    request_id: Annotated[str | None, typer.Option(help="Reuse this ID on retry.")] = None,
    store: Annotated[Path | None, typer.Option(help="Replay store used by the watcher.")] = None,
) -> None:
    """Append an agent-stated decision to an active recording."""
    try:
        decision = AgentDecision(
            objective=objective, category=category, rationale=rationale,
            alternatives=alternative or [], expected_outcome=expected_outcome,
        )
        with ReplayStore(_replay_store_path(store), existing_only=True) as replay_store:
            record = replay_store.log_decision(session_id, decision, request_id=request_id)
    except ValidationError as exc:
        error = exc.errors(include_input=False, include_context=False, include_url=False)[0]
        field = ".".join(map(str, error["loc"]))
        typer.echo(f"Decision could not be logged. {field}: {error['msg']}", err=True)
        raise typer.Exit(code=2) from None
    except ReplayStoreError as exc:
        typer.echo(f"Decision could not be logged. {exc}", err=True)
        raise typer.Exit(code=2) from None
    except (OSError, sqlite3.Error) as exc:
        code = getattr(exc, "sqlite_errorcode", 0) or 0
        message = (
            "Replay store is busy; retry with the same --request-id."
            if code & 0xFF in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}
            else "Check that --store points to a writable replay store."
        )
        typer.echo(f"Decision could not be logged. {message}", err=True)
        raise typer.Exit(code=2) from None
    typer.echo(json.dumps({
        "schema_version": "replay-decision-receipt-1.0",
        "event_id": record.id,
        "session_id": record.session_id,
        "sequence": record.sequence,
        "recorded_at": record.captured_at.isoformat(),
        "provenance": record.provenance,
    }))


@app.command("replay-start")
def replay_start(
    project: Annotated[Path, typer.Argument(exists=True, file_okay=False, resolve_path=True)],
    codex_version: Annotated[
        str, typer.Option(help="Exact Codex adapter version, for example codex-cli 0.165.0.")
    ],
    store: Annotated[
        Path | None, typer.Option(help="Local replay store root; defaults outside the project.")
    ] = None,
    raw_logging: Annotated[
        bool,
        typer.Option(
            "--raw-logging",
            help="Opt in to unredacted local tool input/output storage.",
        ),
    ] = False,
) -> None:
    """Select one project and start a new explicit local recording."""
    store_path = _replay_store_path(store)
    try:
        with ReplayStore(store_path) as replay_store:
            session = replay_store.create_session(
                project, codex_version=codex_version, raw_logging=raw_logging
            )
    except Exception as exc:
        typer.secho(f"FaultMesh replay start failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    hook_command = " ".join(
        [
            "faultmesh",
            "replay-hook",
            shlex.quote(session.id),
            "--store",
            shlex.quote(str(store_path)),
        ]
    )
    typer.echo(
        json.dumps(
            {
                "session": session.model_dump(mode="json"),
                "hook_command": hook_command,
                "hook_matcher": "^(Bash|apply_patch)$",
                "note": "Configure the same command for synchronous PreToolUse and PostToolUse.",
            },
            indent=2,
            sort_keys=True,
        )
    )


@app.command("replay-hook", hidden=True)
def replay_hook(
    session_id: Annotated[str, typer.Argument()],
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Ingest one Codex hook event from stdin for an active selected session."""
    raw = sys.stdin.buffer.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024:
        typer.secho("FaultMesh replay hook input exceeded 1 MiB", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2)
    try:
        event = json.loads(raw)
        with ReplayStore(_replay_store_path(store)) as replay_store:
            capture_hook_event(replay_store, session_id, event)
    except Exception as exc:
        typer.secho(f"FaultMesh replay hook failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc


@app.command("replay-stop")
def replay_stop(
    session_id: Annotated[str, typer.Argument()],
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Stop an active recording; historical evidence remains immutable."""
    try:
        with ReplayStore(_replay_store_path(store)) as replay_store:
            session = replay_store.stop_session(session_id)
    except Exception as exc:
        typer.secho(f"FaultMesh replay stop failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(session.model_dump_json(indent=2))


@app.command("replay-sessions")
def replay_sessions(
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
    saved_live: Annotated[bool, typer.Option(help="List completed project recordings.")] = False,
) -> None:
    """List local recording metadata without reading any Codex history."""
    try:
        root = _replay_store_path(store)
        if saved_live and not (root / "replay.sqlite3").is_file():
            typer.echo("[]")
            return
        with ReplayStore(root, existing_only=saved_live) as replay_store:
            if saved_live:
                typer.echo(json.dumps(replay_store.saved_live_reviews()))
                return
            sessions = replay_store.list_sessions()
    except Exception as exc:
        typer.secho(f"FaultMesh replay list failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            [session.model_dump(mode="json") for session in sessions],
            indent=2,
            sort_keys=True,
        )
    )


@app.command("replay-history-list")
def replay_history_list(
    codex_root: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override the Codex history root."),
    ] = None,
    claude_root: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override the Claude history root."),
    ] = None,
    max_source_bytes: Annotated[int, typer.Option(min=1)] = 64 * 1024 * 1024,
    thread_history: Annotated[
        Path | None,
        typer.Option(
            dir_okay=False,
            resolve_path=True,
            help="Override projected thread-history SQLite path.",
        ),
    ] = None,
    catalog: Annotated[
        Path | None,
        typer.Option(
            dir_okay=False,
            resolve_path=True,
            help="Override Codex state_5.sqlite catalog path.",
        ),
    ] = None,
) -> None:
    """List a redacted metadata index from the two local agent-history dotfolders."""
    try:
        result = discover_history(
            codex_root=codex_root,
            claude_root=claude_root,
            max_source_bytes=max_source_bytes,
            thread_history_path=thread_history,
            catalog_path=catalog,
        )
    except Exception as exc:
        typer.secho(f"FaultMesh history discovery failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(result.model_dump_json(indent=2))


@app.command("replay-history-prompts")
def replay_history_prompts(
    session_id: Annotated[str, typer.Argument(help="Session id returned by replay-history-list.")],
    tool: Annotated[
        str | None, typer.Option(help="Optional codex or claude_code disambiguator.")
    ] = None,
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """List redacted prompt aggregates for one session without reconstruction or model work."""
    if tool not in {None, "codex", "claude_code"}:
        raise typer.BadParameter("tool must be codex or claude_code")
    try:
        result = list_history_prompts(
            session_id,
            tool=cast(HistoryTool, tool) if tool is not None else None,
            store_root=store,
        )
    except Exception as exc:
        typer.secho(f"FaultMesh prompt listing failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        result.model_dump_json(
            indent=2,
            exclude={"prompts": {"__all__": {"search_text"}}},
        )
    )


@app.command("replay-history-search")
def replay_history_search(
    query: Annotated[str, typer.Argument(help="Local prompt, title, or changed-file query.")],
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Search redacted cached history metadata without reconstruction or model work."""
    try:
        result = search_history(query, store_root=store)
    except Exception as exc:
        typer.secho(f"FaultMesh history search failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(result.model_dump_json(indent=2))


@app.command("replay-history-search-refresh")
def replay_history_search_refresh(
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Refresh the local prompt search cache after history discovery."""
    try:
        result = refresh_history_search_index(store_root=store)
    except Exception as exc:
        typer.secho(
            f"FaultMesh history search refresh failed: {exc}",
            fg=typer.colors.RED,
            err=True,
        )
        raise typer.Exit(code=2) from exc
    typer.echo(result.model_dump_json(indent=2))


@app.command("replay-revert-plan")
def replay_revert_plan(
    session_id: Annotated[str, typer.Argument(help="Recorded or stored replay session id.")],
    start: Annotated[int, typer.Option(min=1, help="First recorded step in the prompt.")],
    end: Annotated[int, typer.Option(min=1, help="Last recorded step in the prompt.")],
    tool: Annotated[str, typer.Option(help="codex or claude_code.")] = "codex",
    source: Annotated[str, typer.Option(help="history or replay_store.")] = "history",
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
    project_root: Annotated[
        Path | None,
        typer.Option(
            file_okay=False,
            resolve_path=True,
            help="Optional linked checkout used read-only for unverified reconstruction.",
        ),
    ] = None,
) -> None:
    """Generate a text-only reverse plan; never write files or run commands."""
    if tool not in {"codex", "claude_code"}:
        raise typer.BadParameter("tool must be codex or claude_code")
    if source not in {"history", "replay_store"}:
        raise typer.BadParameter("source must be history or replay_store")
    try:
        if source == "replay_store":
            with ReplayStore(_replay_store_path(store)) as replay_store:
                exported = export_session(replay_store, session_id)
        else:
            exported = import_history_session(
                session_id,
                tool=cast(HistoryTool, tool),
                project_root=project_root,
            )
        result = build_revert_plan(exported, start, end)
    except Exception as exc:
        typer.secho(f"FaultMesh revert plan failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(result.model_dump_json(indent=2))


@app.command("replay-history-watch")
def replay_history_watch(
    codex_root: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override the Codex history root."),
    ] = None,
    claude_root: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override the Claude history root."),
    ] = None,
    interval_seconds: Annotated[float, typer.Option(min=0.0)] = 1.0,
    iterations: Annotated[
        int,
        typer.Option(min=0, help="Polling iterations; zero watches until interrupted."),
    ] = 0,
) -> None:
    """Emit opaque add/modify/remove events by polling history file metadata."""
    watcher = HistoryWatcher(codex_root=codex_root, claude_root=claude_root)
    completed = 0
    try:
        while iterations == 0 or completed < iterations:
            for change in watcher.poll():
                typer.echo(change.model_dump_json())
            completed += 1
            if iterations == 0 or completed < iterations:
                time.sleep(interval_seconds)
    except KeyboardInterrupt:
        return
    except Exception as exc:
        typer.secho(f"FaultMesh history watch failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc


@app.command("replay-history-import")
def replay_history_import(
    session_id: Annotated[str, typer.Argument(help="Session id returned by replay-history-list.")],
    out: Annotated[Path, typer.Option(help="Write a validated replay-export JSON file here.")],
    tool: Annotated[
        str | None,
        typer.Option(help="Optional disambiguator: codex or claude_code."),
    ] = None,
    codex_root: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override the Codex history root."),
    ] = None,
    claude_root: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override the Claude history root."),
    ] = None,
    max_source_bytes: Annotated[int, typer.Option(min=1)] = 64 * 1024 * 1024,
    thread_history: Annotated[
        Path | None,
        typer.Option(
            dir_okay=False,
            resolve_path=True,
            help="Override projected thread-history SQLite path.",
        ),
    ] = None,
    catalog: Annotated[
        Path | None,
        typer.Option(
            dir_okay=False,
            resolve_path=True,
            help="Override Codex state_5.sqlite catalog path.",
        ),
    ] = None,
    project_root: Annotated[
        Path | None,
        typer.Option(
            file_okay=False,
            resolve_path=True,
            help=(
                "Optional linked checkout used read-only for unverified patch reconstruction."
            ),
        ),
    ] = None,
    template_narration: Annotated[
        bool,
        typer.Option(help="Wrap the import in replay-export-2.0 template narration."),
    ] = False,
) -> None:
    """Import one selected local history session with optional read-only reconstruction."""
    if tool not in {None, "codex", "claude_code"}:
        raise typer.BadParameter("tool must be codex or claude_code")
    try:
        exported = import_history_session(
            session_id,
            tool=cast(HistoryTool, tool) if tool is not None else None,
            codex_root=codex_root,
            claude_root=claude_root,
            max_source_bytes=max_source_bytes,
            thread_history_path=thread_history,
            catalog_path=catalog,
            project_root=project_root,
        )
        document: ReplayExport | ReplayNarrationExport = exported
        if template_narration:
            document = build_staged_baseline(exported)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(document.model_dump_json(indent=2) + "\n", encoding="utf-8")
    except Exception as exc:
        typer.secho(f"FaultMesh history import failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            {
                "schema_version": document.schema_version,
                "session_id": exported.session.id,
                "records": len(exported.records),
                "path": str(out.resolve()),
            },
            sort_keys=True,
        )
    )


@app.command("replay-thread-history-smoke")
def replay_thread_history_smoke(
    database: Annotated[
        Path | None,
        typer.Argument(
            dir_okay=False,
            resolve_path=True,
            help="Explicit projected thread-history SQLite database path.",
        ),
    ] = None,
    catalog: Annotated[
        Path | None,
        typer.Option(
            dir_okay=False,
            resolve_path=True,
            help="Optional catalog SQLite database path to compare.",
        ),
    ] = None,
) -> None:
    """Print aggregate-only diagnostics from projected Codex thread history."""
    if database is None:
        target_database = default_codex_thread_history_path()
        target_catalog = (
            catalog
            if catalog is not None
            else (
                default_codex_catalog_path()
                if default_codex_catalog_path().is_file()
                else None
            )
        )
    else:
        target_database = database
        target_catalog = (
            catalog
            if catalog is not None
            else (
                database.parent / "state_5.sqlite"
                if (database.parent / "state_5.sqlite").is_file()
                else None
            )
        )
    try:
        summary = thread_history_smoke_summary(target_database, catalog_path=target_catalog)
    except Exception as exc:
        typer.secho(f"FaultMesh thread history smoke failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(summary.model_dump_json(indent=2))


@app.command("replay-ingest")
def replay_ingest(
    session_id: Annotated[str, typer.Argument()],
    source: Annotated[Path, typer.Argument(exists=True, dir_okay=False, resolve_path=True)],
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
    source_name: Annotated[str | None, typer.Option(help="Stable logical source identity.")] = None,
) -> None:
    """Ingest append-only replay-capture-1.0 NDJSON without executing it."""
    try:
        with ReplayStore(_replay_store_path(store)) as replay_store:
            result = ingest_jsonl(replay_store, session_id, source, source_name=source_name)
    except Exception as exc:
        typer.secho(f"FaultMesh replay ingest failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(json.dumps(result.__dict__, indent=2, sort_keys=True))


@app.command("replay-delete")
def replay_delete(
    session_id: Annotated[str, typer.Argument()],
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Delete one whole selected recording and its unreferenced local content."""
    try:
        with ReplayStore(_replay_store_path(store)) as replay_store:
            replay_store.delete_session(session_id)
    except Exception as exc:
        typer.secho(f"FaultMesh replay delete failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(json.dumps({"deleted_session": session_id}, sort_keys=True))


@app.command("replay-timeline")
def replay_timeline(
    session_id: Annotated[str, typer.Argument()],
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Print an ordered evidence timeline without touching the original checkout."""
    try:
        with ReplayStore(_replay_store_path(store)) as replay_store:
            entries = timeline(replay_store, session_id)
    except Exception as exc:
        typer.secho(f"FaultMesh replay timeline failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            [entry.model_dump(mode="json") for entry in entries],
            indent=2,
            sort_keys=True,
        )
    )


@app.command("replay-records")
def replay_records(
    session_id: Annotated[str, typer.Argument()],
    after: Annotated[int, typer.Option(min=0, max=2**63 - 1, help="Last sequence read.")] = 0,
    limit: Annotated[int, typer.Option(min=1, max=200)] = 50,
    follow: Annotated[bool, typer.Option(help="Stream committed pages as they arrive.")] = False,
    tail: Annotated[int | None, typer.Option(min=1, max=200)] = None,
    before: Annotated[int | None, typer.Option(min=1, max=2**63 - 1)] = None,
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Read a page of committed records for incremental timeline consumers."""
    if before is not None and (after or follow or tail is not None):
        raise typer.BadParameter("--before cannot be combined with --after, --follow or --tail")
    try:
        with ReplayStore(_replay_store_path(store), existing_only=True) as replay_store:
            if tail is not None:
                after = max(after, replay_store.current_sequence(session_id) - tail)
            first = True
            while True:
                records = (
                    replay_store.records_before(session_id, before, limit=limit)
                    if before is not None
                    else replay_store.records_after(session_id, after, limit=limit)
                )
                payload: dict[str, object] = {
                    "schema_version": "replay-record-page-1.0",
                    "records": [record.model_dump(mode="json") for record in records],
                }
                if follow or before is not None:
                    payload.update({
                        "session_id": session_id,
                        "after": after if before is None else (
                            records[0].sequence - 1 if records else 0
                        ),
                        "changes": {
                            record.sequence: [item.model_dump(mode="json") for item in changes]
                            for record in records
                            if (changes := live_changes(replay_store, record, line_counts=True))
                        },
                    })
                if first and follow and tail is not None and after:
                    # Recover prompt identity after a restart without projecting all older events.
                    payload["prompts"] = live_prompt_anchors(replay_store, session_id, after)
                if records or first or not follow:
                    typer.echo(json.dumps(payload))
                first = False
                if not follow:
                    return
                if records:
                    after = records[-1].sequence
                elif replay_store.get_session(session_id).status == SessionStatus.STOPPED:
                    # A final write may have committed between reading the page and status.
                    if replay_store.current_sequence(session_id) <= after:
                        return
                else:
                    time.sleep(.15)
    except (KeyError, ReplayStoreError, OSError, sqlite3.Error):
        typer.echo("FaultMesh replay records unavailable. Check the recording and store.", err=True)
        raise typer.Exit(code=2) from None


@app.command("replay-live-file")
def replay_live_file(
    session_id: Annotated[str, typer.Argument()],
    sequence: Annotated[int, typer.Argument(min=1, max=2**63 - 1)],
    file_path: Annotated[str, typer.Argument()],
    store: Annotated[Path | None, typer.Option()] = None,
) -> None:
    """Read only the selected file's historical evidence from a committed checkpoint."""
    try:
        with ReplayStore(_replay_store_path(store), existing_only=True) as replay_store:
            typer.echo(json.dumps(live_file(replay_store, session_id, sequence, file_path)))
    except (KeyError, ReplayStoreError, OSError, sqlite3.Error):
        typer.echo("Historical file evidence is unavailable.", err=True)
        raise typer.Exit(code=2) from None


@app.command("replay-live-context")
def replay_live_context(
    session_id: Annotated[str, typer.Argument()],
    thread: Annotated[str | None, typer.Option(help="Select one Codex thread.")] = None,
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Read a compact, source-linked evidence packet from committed activity."""
    try:
        with ReplayStore(_replay_store_path(store), existing_only=True) as replay_store:
            packet = live_context(replay_store, session_id, thread)
    except KeyError:
        typer.echo("FaultMesh live context failed. Recording not found.", err=True)
        raise typer.Exit(code=2) from None
    except (ReplayStoreError, OSError, sqlite3.Error):
        typer.echo("Live context unavailable. Check the recording, thread and store.", err=True)
        raise typer.Exit(code=2) from None
    typer.echo(json.dumps(packet, ensure_ascii=False))


@app.command("replay-checkpoint")
def replay_checkpoint(
    session_id: Annotated[str, typer.Argument()],
    sequence: Annotated[int, typer.Argument(min=1)],
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Select one stored checkpoint read-only; never apply or execute it."""
    try:
        with ReplayStore(_replay_store_path(store)) as replay_store:
            selected = select_checkpoint(replay_store, session_id, sequence)
    except Exception as exc:
        typer.secho(f"FaultMesh replay checkpoint failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(selected.model_dump_json(indent=2))


@app.command("replay-export")
def replay_export(
    session_id: Annotated[str, typer.Argument()],
    out: Annotated[Path, typer.Option(help="Write deterministic offline replay JSON here.")],
    store: Annotated[Path | None, typer.Option(help="Local replay store root.")] = None,
) -> None:
    """Export stored replay evidence without reading the selected checkout."""
    try:
        with ReplayStore(_replay_store_path(store)) as replay_store:
            exported = export_session(replay_store, session_id)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(exported.model_dump_json(indent=2) + "\n", encoding="utf-8")
    except Exception as exc:
        typer.secho(f"FaultMesh replay export failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            {
                "schema_version": exported.schema_version,
                "session_id": session_id,
                "records": len(exported.records),
                "path": str(out.resolve()),
            },
            sort_keys=True,
        )
    )


@app.command("replay-view-export")
def replay_view_export(
    export_file: Annotated[Path, typer.Argument(exists=True, dir_okay=False, resolve_path=True)],
    sequence: Annotated[int, typer.Option(min=1)],
) -> None:
    """Select historical source from an offline export with no store or checkout."""
    try:
        selected = select_export_checkpoint(load_export(export_file), sequence)
    except Exception as exc:
        typer.secho(f"FaultMesh exported replay failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(selected.model_dump_json(indent=2))


@app.command("replay-model-inventory")
def replay_model_inventory(
    search_root: Annotated[list[Path], typer.Argument(exists=True, resolve_path=True)],
    available_memory_bytes: Annotated[
        int | None,
        typer.Option(
            min=0,
            help="Optional measured available memory; omitted means not measured.",
        ),
    ] = None,
) -> None:
    """Hash local GGUF files under explicit roots without loading or downloading them."""
    inventory = inventory_local_models(search_root, available_memory_bytes=available_memory_bytes)
    typer.echo(inventory.model_dump_json(indent=2))


@app.command("replay-model-status")
def replay_model_status(
    settings_file: Annotated[
        Path | None,
        typer.Option(dir_okay=False, resolve_path=True, help="Override model settings file."),
    ] = None,
) -> None:
    """Report local narration readiness as fixed-shape JSON."""
    try:
        status = model_status(load_model_settings(settings_file))
    except (OSError, ValueError):
        typer.echo(
            json.dumps(
                {
                    "ready": False,
                    "status": "check_failed",
                    "message": "Local AI settings could not be read.",
                },
                sort_keys=True,
            )
        )
        return
    typer.echo(status.model_dump_json())


@app.command("replay-model-select")
def replay_model_select(
    model_path: Annotated[
        Path,
        typer.Argument(exists=True, dir_okay=False, resolve_path=True),
    ],
    preset: Annotated[
        str, typer.Option(help="small-1.5b, medium-3b, or large-7b")
    ] = "medium-3b",
) -> None:
    """Select an existing local GGUF without exposing its path in output."""
    if model_path.suffix.lower() != ".gguf":
        raise typer.BadParameter("selected model must be a GGUF file")
    if preset not in MODEL_PRESETS:
        raise typer.BadParameter("unknown model preset")
    current = load_model_settings()
    save_model_settings(
        current.model_copy(
            update={"selected_model_path": str(model_path), "preset": preset}
        )
    )
    typer.echo(
        json.dumps(
            {"selected": True, "model_filename": model_path.name, "preset": preset},
            sort_keys=True,
        )
    )


@app.command("replay-model-download")
def replay_model_download(
    model_id: Annotated[str, typer.Argument()] = "qwen2.5-3b-instruct-q4-k-m",
    destination: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override local model directory."),
    ] = None,
    settings_file: Annotated[
        Path | None,
        typer.Option(dir_okay=False, resolve_path=True, help="Override model settings file."),
    ] = None,
) -> None:
    """Download a user-selected verified registry model and stream aggregate progress."""
    model = next((item for item in MODEL_REGISTRY if item.id == model_id), None)
    if model is None:
        raise typer.BadParameter("unknown model id")
    model_dir = destination or default_model_dir() / model.id
    total_bytes = sum(item.size_bytes for item in model.artifacts)
    completed_before = 0
    paths: list[Path] = []
    try:
        for artifact in model.artifacts:
            target = model_dir / artifact.filename

            def progress(
                downloaded: int,
                _artifact_total: int,
                *,
                base: int = completed_before,
            ) -> None:
                typer.echo(
                    json.dumps(
                        {
                            "event": "progress",
                            "downloaded_bytes": base + downloaded,
                            "total_bytes": total_bytes,
                        },
                        sort_keys=True,
                    )
                )

            paths.append(download_model(artifact.url, target, progress))
            completed_before += artifact.size_bytes
        current = load_model_settings(settings_file)
        saved = current.model_copy(
            update={"selected_model_path": str(paths[0]), "preset": model.preset}
        )
        save_model_settings(saved, settings_file)
    except Exception as exc:
        code, message = model_download_error(exc)
        typer.echo(json.dumps({"event": "error", "code": code, "message": message}, sort_keys=True))
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            {"event": "done", "model_id": model.id, "artifacts": len(paths)},
            sort_keys=True,
        )
    )


@app.command("replay-narrate-session")
def replay_narrate_session(
    session_id: Annotated[str, typer.Argument()],
    tool: Annotated[str, typer.Option(help="codex or claude_code")] = "codex",
    project_root: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Optional linked checkout."),
    ] = None,
    settings_file: Annotated[
        Path | None,
        typer.Option(dir_okay=False, resolve_path=True, help="Override model settings file."),
    ] = None,
    cache_dir: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override narration cache."),
    ] = None,
    rerun: Annotated[bool, typer.Option(help="Clear this session cache before narration.")] = False,
) -> None:
    """Import one session, stream its baseline, then title chapters newest-first."""
    if tool not in {"codex", "claude_code"}:
        raise typer.BadParameter("tool must be codex or claude_code")
    cache = PersistentNarrationCache(cache_dir)
    try:
        exported = import_history_session(
            session_id,
            tool=cast(HistoryTool, tool),
            project_root=project_root,
        )
        if rerun:
            cache.clear_session_cache(session_content_hash(exported))
        baseline = build_staged_baseline(exported)
        typer.echo(
            json.dumps(
                {"event": "baseline", "export": baseline.model_dump(mode="json")},
                sort_keys=True,
            )
        )
        settings = load_model_settings(settings_file)
        status = model_status(settings)
        if not status.ready or settings.selected_model_path is None:
            typer.echo(
                json.dumps({"event": "error", "message": status.message}, sort_keys=True)
            )
            raise typer.Exit(code=2)
        preset = MODEL_PRESETS[settings.preset]
        with LlamaServer(
            settings.llama_server_executable,
            Path(settings.selected_model_path),
            context_size=preset.context_size,
            startup_timeout=preset.timeout_seconds,
        ) as server:
            server_status = server.start()
            if not server_status.ready or server_status.endpoint is None:
                typer.echo(
                    json.dumps(
                        {"event": "error", "message": server_status.message}, sort_keys=True
                    )
                )
                raise typer.Exit(code=2)
            inference_backend = LlamaCppServerBackend(
                server_status.endpoint,
                model=Path(settings.selected_model_path).name,
                timeout_seconds=preset.timeout_seconds,
                max_output_tokens=preset.max_output_tokens,
            )

            def report(
                stage: str,
                done: int,
                total: int,
                partial: ReplayNarrationExport,
            ) -> None:
                if stage == "baseline":
                    return
                if stage == "prompt":
                    understanding = partial.prompt_understanding
                    if understanding is None or not understanding.prompts:
                        return
                    payload = {
                        "event": "prompt",
                        "done": done,
                        "total": total,
                        "prompt": understanding.prompts[-1].model_dump(mode="json"),
                        "prompt_understanding": understanding.model_dump(mode="json"),
                    }
                elif stage == "prompt-check":
                    if not partial.prompt_claim_checks:
                        return
                    payload = {
                        "event": "prompt-check",
                        "done": done,
                        "total": total,
                        "prompt_check": partial.prompt_claim_checks[-1].model_dump(
                            mode="json"
                        ),
                    }
                elif stage == "chapter":
                    chapter = partial.chapters[-done]
                    payload = {
                        "event": "chapter",
                        "done": done,
                        "total": total,
                        "chapter": chapter.model_dump(mode="json"),
                        "chapter_run": partial.chapter_run.model_dump(mode="json"),
                    }
                elif stage == "summary":
                    payload = {
                        "event": "summary",
                        "done": done,
                        "total": total,
                        "summary": (
                            partial.summary.model_dump(mode="json")
                            if partial.summary is not None
                            else None
                        ),
                    }
                else:
                    payload = {"event": stage, "done": done, "total": total}
                typer.echo(json.dumps(payload, sort_keys=True))

            with LocalNarrationWorker[ReplayNarrationExport]() as worker:
                narrated = worker.submit(
                    lambda: run_staged_narration(
                        exported,
                        inference_backend,
                        preset,
                        on_stage=report,
                        cache=cache,
                    )
                ).result()
            typer.echo(
                json.dumps(
                    {"event": "done", "export": narrated.model_dump(mode="json")},
                    sort_keys=True,
                )
            )
    except typer.Exit:
        raise
    except Exception as exc:
        typer.echo(json.dumps({"event": "error", "message": str(exc)[:500]}, sort_keys=True))
        raise typer.Exit(code=2) from exc
    finally:
        cache.close()


def _on_demand_runtime(
    session_id: str,
    tool: str,
    project_root: Path | None,
    settings_file: Path | None,
    cache_dir: Path | None,
    operation: str,
    start_sequence: int,
    end_sequence: int | None = None,
) -> None:
    if tool not in {"codex", "claude_code"}:
        raise typer.BadParameter("tool must be codex or claude_code")
    cache = PersistentNarrationCache(cache_dir)
    try:
        exported = import_history_session(
            session_id,
            tool=cast(HistoryTool, tool),
            project_root=project_root,
        )
        settings = load_model_settings(settings_file)
        status = model_status(settings)
        if not status.ready or settings.selected_model_path is None:
            raise RuntimeError(status.message)
        preset = MODEL_PRESETS[settings.preset]
        with LlamaServer(
            settings.llama_server_executable,
            Path(settings.selected_model_path),
            context_size=preset.context_size,
            startup_timeout=preset.timeout_seconds,
        ) as server:
            server_status = server.start()
            if not server_status.ready or server_status.endpoint is None:
                raise RuntimeError(server_status.message)
            inference_backend = LlamaCppServerBackend(
                server_status.endpoint,
                model=Path(settings.selected_model_path).name,
                timeout_seconds=preset.timeout_seconds,
                max_output_tokens=preset.max_output_tokens,
            )
            if operation == "explain":
                step = explain_step_on_demand(
                    exported,
                    start_sequence,
                    inference_backend,
                    preset,
                    cache=cache,
                )
                payload: dict[str, object] = {
                    "event": "result",
                    "step": step.model_dump(mode="json"),
                }
            elif operation == "selection" and end_sequence is not None:
                summary = summarize_selection_on_demand(
                    exported,
                    start_sequence,
                    end_sequence,
                    inference_backend,
                    preset,
                    cache=cache,
                )
                payload = {
                    "event": "result",
                    "summary": summary.model_dump(mode="json"),
                }
            else:
                raise ValueError("unsupported on-demand narration operation")
            typer.echo(json.dumps(payload, sort_keys=True))
    except typer.Exit:
        raise
    except Exception as exc:
        typer.echo(json.dumps({"event": "error", "message": str(exc)[:500]}, sort_keys=True))
        raise typer.Exit(code=2) from exc
    finally:
        cache.close()


@app.command("replay-explain-step")
def replay_explain_step(
    session_id: Annotated[str, typer.Argument()],
    sequence: Annotated[int, typer.Argument(min=1)],
    tool: Annotated[str, typer.Option(help="codex or claude_code")] = "codex",
    project_root: Annotated[Path | None, typer.Option(file_okay=False, resolve_path=True)] = None,
    settings_file: Annotated[Path | None, typer.Option(dir_okay=False, resolve_path=True)] = None,
    cache_dir: Annotated[Path | None, typer.Option(file_okay=False, resolve_path=True)] = None,
) -> None:
    """Check and explain one replay step through the shared local cache."""
    _on_demand_runtime(
        session_id,
        tool,
        project_root,
        settings_file,
        cache_dir,
        "explain",
        sequence,
    )


@app.command("replay-explain-code")
def replay_explain_code(
    selection_json: Annotated[str, typer.Argument(help="Recorded selection coordinates as JSON.")],
    store: Annotated[Path | None, typer.Option(file_okay=False, resolve_path=True)] = None,
    settings_file: Annotated[Path | None, typer.Option(dir_okay=False, resolve_path=True)] = None,
    cache_dir: Annotated[Path | None, typer.Option(file_okay=False, resolve_path=True)] = None,
    progress: Annotated[bool, typer.Option(help="Stream observable explanation stages.")] = False,
) -> None:
    """Explain one exact selection from captured historical bytes."""
    try:
        if len(selection_json.encode("utf-8")) > 8192:
            raise ValueError("selection metadata exceeds its limit")
        selection = CodeSelection.model_validate_json(selection_json)
    except ValueError:
        typer.echo(json.dumps({"event": "error", "message": "Invalid recorded code selection."}))
        raise typer.Exit(code=2) from None

    def report(stage: str) -> None:
        typer.echo(json.dumps({"event": "progress", "stage": stage}))

    try:
        explanation = explain_code(
            selection,
            _replay_store_path(store),
            settings_file,
            cache_dir,
            progress=report if progress else None,
        )
        answer: dict[str, object] = {"status": "explained", **explanation.model_dump(mode="json")}
    except SelectionUnavailable as exc:
        answer = {"status": "unavailable", "message": str(exc)}
        if exc.refresh_model_status:
            answer["refresh_model_status"] = True
    except (RuntimeError, sqlite3.Error, OSError, ValueError) as exc:
        cause = exc.__cause__
        timed_out = isinstance(exc, TimeoutError) or isinstance(cause, TimeoutError) or isinstance(
            getattr(cause, "reason", None), TimeoutError
        )
        answer = {
            "status": "timed_out" if timed_out else "failed",
            "message": (
                "The local model did not respond in time. Try again."
                if timed_out
                else "The local explanation failed. Check the model and try again."
            ),
        }
    typer.echo(json.dumps({"event": "result", "code": answer}, ensure_ascii=False))


@app.command("replay-context-question")
def replay_context_question(
    selection_json: Annotated[str, typer.Argument(help="Recorded selection coordinates as JSON.")],
    store: Annotated[Path | None, typer.Option(file_okay=False, resolve_path=True)] = None,
) -> None:
    """Produce a local question preview without starting inference."""
    try:
        if len(selection_json.encode("utf-8")) > 8192:
            raise ValueError("invalid selection size")
        selection = CodeSelection.model_validate_json(selection_json)
        result = {
            "status": "ready",
            "question": contextual_question(selection, _replay_store_path(store)),
        }
    except SelectionUnavailable as exc:
        result = {"status": "unavailable", "message": str(exc)}
    except (RuntimeError, ValueError, sqlite3.Error, OSError):
        result = {
            "status": "unavailable", "message": "The recorded selection could not be verified.",
        }
    typer.echo(json.dumps(result, ensure_ascii=False))


@app.command("replay-summarize-selection")
def replay_summarize_selection(
    session_id: Annotated[str, typer.Argument()],
    start_sequence: Annotated[int, typer.Argument(min=1)],
    end_sequence: Annotated[int, typer.Argument(min=1)],
    tool: Annotated[str, typer.Option(help="codex or claude_code")] = "codex",
    project_root: Annotated[Path | None, typer.Option(file_okay=False, resolve_path=True)] = None,
    settings_file: Annotated[Path | None, typer.Option(dir_okay=False, resolve_path=True)] = None,
    cache_dir: Annotated[Path | None, typer.Option(file_okay=False, resolve_path=True)] = None,
) -> None:
    """Summarize a contiguous replay range through the shared local cache."""
    _on_demand_runtime(
        session_id,
        tool,
        project_root,
        settings_file,
        cache_dir,
        "selection",
        start_sequence,
        end_sequence,
    )


@app.command("replay-narrate")
def replay_narrate(
    export_file: Annotated[Path, typer.Argument(exists=True, dir_okay=False, resolve_path=True)],
    out: Annotated[Path, typer.Option(help="Write replay-export-2.0 JSON here.")],
    backend: Annotated[str, typer.Option(help="none, llama-cli, or llama-server")] = "none",
    preset: Annotated[
        str, typer.Option(help="small-1.5b, medium-3b, or large-7b resource caps")
    ] = "medium-3b",
    model_path: Annotated[Path | None, typer.Option(help="Explicit local GGUF path")] = None,
    llama_executable: Annotated[str, typer.Option()] = "llama-cli",
    endpoint: Annotated[str | None, typer.Option(help="Loopback llama-server endpoint")] = None,
    model_name: Annotated[str, typer.Option(help="Server-reported local model name")] = (
        "local-model"
    ),
    cache_dir: Annotated[
        Path | None,
        typer.Option(file_okay=False, resolve_path=True, help="Override local narration cache."),
    ] = None,
) -> None:
    """Add local checked narration to an offline replay export; never touch its checkout."""
    try:
        document = load_replay_document(export_file)
        if not isinstance(document, ReplayExport):
            raise ValueError("input is already an enriched replay-export-2.0 document")
        if preset not in MODEL_PRESETS:
            raise ValueError(f"unknown preset: {preset}")
        selected = MODEL_PRESETS[preset]
        inference_backend: InferenceBackend | None = None
        if backend == "llama-cli":
            if model_path is None or not model_path.is_file():
                raise ValueError("llama-cli requires an existing explicit --model-path")
            inference_backend = LlamaCppCliBackend(
                llama_executable,
                model_path,
                timeout_seconds=selected.timeout_seconds,
                context_size=selected.context_size,
                max_output_tokens=selected.max_output_tokens,
            )
        elif backend == "llama-server":
            if endpoint is None:
                raise ValueError("llama-server requires an explicit loopback --endpoint")
            inference_backend = LlamaCppServerBackend(
                endpoint,
                model=model_name,
                timeout_seconds=selected.timeout_seconds,
                max_output_tokens=selected.max_output_tokens,
            )
        elif backend != "none":
            raise ValueError("backend must be none, llama-cli, or llama-server")
        narration_cache = PersistentNarrationCache(cache_dir) if cache_dir is not None else None
        try:
            enriched = run_narration(
                document,
                inference_backend,
                preset,
                cache=narration_cache,
            )
        finally:
            if narration_cache is not None:
                narration_cache.close()
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(enriched.model_dump_json(indent=2) + "\n", encoding="utf-8")
    except Exception as exc:
        typer.secho(f"FaultMesh replay narration failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            {
                "schema_version": enriched.schema_version,
                "mode": "no-model" if backend == "none" else backend,
                "steps": len(enriched.narration),
                "chapters": len(enriched.chapters),
                "path": str(out.resolve()),
            },
            sort_keys=True,
        )
    )


@app.command("replay-evaluate")
def replay_evaluate(
    observations: Annotated[Path, typer.Argument(exists=True, dir_okay=False, resolve_path=True)],
    out: Annotated[Path, typer.Option(help="Write schema-checked offline report JSON here.")],
) -> None:
    """Compare frozen offline observations without calling a model or touching a checkout."""
    try:
        report = evaluate_file(observations, out)
    except Exception as exc:
        typer.secho(f"FaultMesh replay evaluation failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc
    typer.echo(
        json.dumps(
            {
                "schema_version": report.schema_version,
                "status": report.status,
                "decision": report.decision,
                "runs": len(report.run_metrics),
                "path": str(out.resolve()),
            },
            sort_keys=True,
        )
    )


@app.command("replay-schema")
def replay_schema(
    contract: Annotated[
        str,
        typer.Argument(
            help=(
                "capture, export, narration-export, claims, chapter-proposals, "
                "evaluation-input, or evaluation-report"
            )
        ),
    ],
) -> None:
    """Print the strict machine-readable capture or export JSON Schema."""
    if contract == "capture":
        schema = CaptureEnvelope.model_json_schema()
    elif contract == "export":
        schema = ReplayExport.model_json_schema()
    elif contract == "narration-export":
        schema = ReplayNarrationExport.model_json_schema()
    elif contract == "claims":
        schema = ClaimBatch.model_json_schema()
    elif contract == "chapter-proposals":
        schema = ChapterProposalBatch.model_json_schema()
    elif contract == "evaluation-input":
        schema = EvaluationInput.model_json_schema()
    elif contract == "evaluation-report":
        schema = EvaluationReport.model_json_schema()
    else:
        raise typer.BadParameter(
            "contract must be capture, export, narration-export, claims, chapter-proposals, "
            "evaluation-input, or evaluation-report"
        )
    typer.echo(json.dumps(schema, indent=2, sort_keys=True))


@app.command("replay-demo")
def replay_demo() -> None:
    """Run a no-model disposable capture/export/playback demonstration."""
    with tempfile.TemporaryDirectory(prefix="faultmesh-replay-demo-") as temporary:
        base = Path(temporary)
        project = base / "project"
        project.mkdir()
        source = project / "value.py"
        source.write_text("def value() -> int:\n    return 1\n", encoding="utf-8")
        store_root = base / "store"
        export_path = base / "replay.json"
        with ReplayStore(store_root) as replay_store:
            session = replay_store.create_session(project, codex_version="synthetic-demo-no-agent")
            source.write_text("def value() -> int:\n    return 2\n", encoding="utf-8")
            later = replay_store.capture_checkpoint(session.id, provenance="synthetic_demo")
            exported = export_session(replay_store, session.id)
            export_path.write_text(exported.model_dump_json(indent=2) + "\n", encoding="utf-8")
        shutil.rmtree(project)
        earlier = select_export_checkpoint(load_export(export_path), 1)
        latest = select_export_checkpoint(load_export(export_path), later.sequence)
        typer.echo(
            json.dumps(
                {
                    "checkout_exists_during_playback": project.exists(),
                    "earlier_source": earlier.files[0].text,
                    "later_source": latest.files[0].text,
                    "model_used": False,
                    "original_checkout_written_during_playback": False,
                    "records": len(exported.records),
                    "schema_version": exported.schema_version,
                },
                indent=2,
                sort_keys=True,
            )
        )


@app.command("spectate")
def spectate_command(
    watch_root: Annotated[Path, typer.Argument(exists=True, file_okay=False, resolve_path=False)],
    max_files: Annotated[int, typer.Option(min=1, max=100_000)] = 2_000,
    max_file_bytes: Annotated[int, typer.Option(min=1, max=32 * 1024 * 1024)] = 512 * 1024,
    max_diff_lines: Annotated[int, typer.Option(min=1)] = 2_000,
    max_events_per_second: Annotated[int, typer.Option(min=1)] = 200,
    max_line_length: Annotated[int, typer.Option(min=1)] = 20_000,
    max_stdout_line_bytes: Annotated[int, typer.Option(min=512)] = 1024 * 1024,
    debounce_ms: Annotated[int, typer.Option(min=0)] = 250,
    poll_ms: Annotated[int, typer.Option(min=1)] = 100,
    store: Annotated[
        Path | None, typer.Option(help="Replay store for observed snapshots.")
    ] = None,
    max_snapshot_bytes: Annotated[int, typer.Option(min=1)] = 32 * 1024 * 1024,
    max_store_bytes: Annotated[int, typer.Option(min=1)] = 512 * 1024 * 1024,
    observe_codex: Annotated[
        bool, typer.Option("--codex/--no-codex", help="Discover local Codex activity.")
    ] = True,
    resume_recording: Annotated[
        str | None, typer.Option(help="Continue a watcher recording.")
    ] = None,
    new_recording: Annotated[bool, typer.Option(help="Start a fresh recording.")] = False,
    review_only: Annotated[
        bool, typer.Option(help="Read file changes through committed replay pages.")
    ] = False,
    coverage: Annotated[
        Path | None,
        typer.Option(
            exists=True,
            dir_okay=False,
            resolve_path=True,
            help="Optional V2 evidence export used only for stale-hash facts.",
        ),
    ] = None,
) -> None:
    """Record local UTF-8 file changes and stream settled observations as NDJSON."""
    defaults = default_limits()
    limits = defaults.model_copy(
        update={
            "max_files": max_files,
            "max_file_bytes": max_file_bytes,
            "max_diff_lines": max_diff_lines,
            "max_events_per_second": max_events_per_second,
            "max_line_length": max_line_length,
            "max_stdout_line_bytes": max_stdout_line_bytes,
            "debounce_ms": debounce_ms,
            "poll_ms": poll_ms,
            "max_snapshot_bytes": max_snapshot_bytes,
            "max_store_bytes": max_store_bytes,
        }
    )
    evidence_hashes: dict[str, set[str]] = {}
    if coverage is not None:
        exported = load_v2_export(coverage)
        for case in exported.tests:
            if case.observation is None:
                continue
            for observed in case.observation.symbols:
                evidence_hashes.setdefault(observed.path, set()).add(observed.content_sha256)
    try:
        with ReplayStore(_replay_store_path(store)) as replay_store:
            engine = SpectateEngine(
                watch_root,
                limits=limits,
                sink=stdout_sink,
                evidence_hashes=evidence_hashes,
                store=replay_store,
                observe_codex=observe_codex,
                resume_recording=resume_recording,
                new_recording=new_recording,
                review_only=review_only,
            )
            typer.echo(
                f"FaultMesh spectate watching {watch_root.name}; no tests are rerun.",
                err=True,
            )
            run_until_stdin_close_or_signal(engine)
    except (OSError, ReplayStoreError, SpectateError, ValueError, sqlite3.Error) as exc:
        typer.secho(f"FaultMesh spectate failed: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc


@app.command()
def version() -> None:
    typer.echo(__version__)


if __name__ == "__main__":
    app()
