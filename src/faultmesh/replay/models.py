"""Versioned contracts for local capture and replay evidence."""

from __future__ import annotations

import hashlib
from datetime import datetime
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

REPLAY_SCHEMA_VERSION = "replay-store-1.0"
CAPTURE_SCHEMA_VERSION = "replay-capture-1.0"
EXPORT_SCHEMA_VERSION = "replay-export-1.1"
CODEX_ROLLOUT_PROVENANCE = "codex_rollout"


class ReplayModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CaptureLimits(ReplayModel):
    max_files: int = Field(default=2_000, ge=1, le=100_000)
    max_file_bytes: int = Field(default=512 * 1024, ge=1, le=32 * 1024 * 1024)
    max_snapshot_bytes: int = Field(default=32 * 1024 * 1024, ge=1)
    max_store_bytes: int = Field(default=512 * 1024 * 1024, ge=1)
    max_text_field_bytes: int = Field(default=64 * 1024, ge=128, le=4 * 1024 * 1024)


class SessionStatus(StrEnum):
    ACTIVE = "active"
    STOPPED = "stopped"


class RecordKind(StrEnum):
    INITIAL_SNAPSHOT = "initial_snapshot"
    PRE_TOOL = "pre_tool"
    POST_TOOL = "post_tool"
    CHECKPOINT = "checkpoint"
    GAP = "gap"
    UNSUPPORTED = "unsupported"


class AgentRecordKind(StrEnum):
    DECISION = "decision"


class CodexActivity(StrEnum):
    SESSION_STARTED = "session_started"
    TURN_STARTED = "turn_started"
    TURN_COMPLETED = "turn_completed"
    TURN_INTERRUPTED = "turn_interrupted"
    CONTEXT_COMPACTED = "context_compacted"
    USER_PROMPT = "user_prompt"
    AGENT_MESSAGE = "agent_message"
    PLAN = "plan"
    TOOL_CALL = "tool_call"
    TOOL_RESULT = "tool_result"
    EDIT_PATCH = "edit_patch"
    TOKEN_USAGE = "token_usage"
    ERROR = "error"


class DecisionCategory(StrEnum):
    PLAN = "plan"
    IMPLEMENTATION = "implementation"
    REVISED_APPROACH = "revised-approach"
    TESTING = "testing"
    COMPLETION = "completion"


MAX_DECISION_FIELD_BYTES = 1024


class AgentDecision(ReplayModel):
    category: DecisionCategory = DecisionCategory.IMPLEMENTATION
    objective: str
    rationale: str | None = None
    alternatives: list[str] = Field(default_factory=list, max_length=4)
    expected_outcome: str | None = None

    @field_validator("objective", "rationale", "expected_outcome")
    @classmethod
    def bounded_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip()
        if not value or any(
            ord(character) < 32 and character not in "\t\n\r" for character in value
        ):
            raise ValueError("provide non-empty text without control characters")
        if len(value.encode("utf-8")) > MAX_DECISION_FIELD_BYTES:
            raise ValueError(f"text must be at most {MAX_DECISION_FIELD_BYTES} UTF-8 bytes")
        return value

    @field_validator("alternatives")
    @classmethod
    def bounded_alternatives(cls, values: list[str]) -> list[str]:
        return [cls.bounded_text(value) or "" for value in values]


class AttributionStatus(StrEnum):
    NOT_APPLICABLE = "not_applicable"
    TOOL_BOUNDARY = "tool_boundary"
    OBSERVED_CHECKPOINT = "observed_checkpoint"
    UNKNOWN = "unknown"


class Completeness(StrEnum):
    COMPLETE = "complete"
    PARTIAL = "partial"
    MISSING = "missing"
    UNSUPPORTED = "unsupported"


class ImportSource(StrEnum):
    CODEX = "codex"
    CLAUDE_CODE = "claude_code"


class TestState(StrEnum):
    PASSED = "pass"
    FAILED = "fail"
    ERROR = "error"
    SKIPPED = "skipped"
    NOT_OBSERVED = "not_observed"
    INCOMPLETE = "incomplete"


class TestAssociation(StrEnum):
    CONTENT_IDENTITY = "content_identity"
    CONTROLLED_NO_WRITE = "controlled_no_write"
    NEARBY_UNVERIFIED = "nearby_in_time_state_unverified"
    NONE = "none"


class SkipReason(StrEnum):
    IGNORED_DIRECTORY = "ignored_directory"
    IGNORED_ARTIFACT = "ignored_artifact"
    SECRET_LIKE_NAME = "secret_like_name"
    SYMLINK = "symlink"
    NON_PYTHON_SOURCE = "non_python_source"
    NON_UTF8 = "non_utf8"
    BINARY = "binary"
    FILE_TOO_LARGE = "file_too_large"
    SNAPSHOT_LIMIT = "snapshot_limit"
    FILE_LIMIT = "file_limit"
    CHANGED_DURING_READ = "changed_during_read"
    READ_ERROR = "read_error"


class SkippedPath(ReplayModel):
    path: str
    reason: SkipReason | str
    detail: str | None = None

    @field_validator("path")
    @classmethod
    def safe_relative_path(cls, value: str) -> str:
        if not value or value.startswith("/") or ".." in value.split("/"):
            raise ValueError("path must be project-relative")
        return value


class CapturedFile(ReplayModel):
    path: str
    content_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size: int = Field(ge=0)
    mtime_ns: int = Field(ge=0)
    # Older manifests retain their Python parse metadata.
    parse_ok: bool | None = None
    parse_error: str | None = None

    @field_validator("path")
    @classmethod
    def safe_relative_path(cls, value: str) -> str:
        if not value or value.startswith("/") or ".." in value.split("/"):
            raise ValueError("path must be project-relative")
        return value


class SnapshotManifest(ReplayModel):
    schema_version: Literal["replay-store-1.0"] = "replay-store-1.0"
    id: str = Field(pattern=r"^manifest:[0-9a-f]{64}$")
    files: list[CapturedFile]
    skipped: list[SkippedPath] = Field(default_factory=list)
    partial: bool = False

    @model_validator(mode="after")
    def unique_paths(self) -> SnapshotManifest:
        paths = [item.path for item in self.files]
        if len(paths) != len(set(paths)):
            raise ValueError("manifest file paths must be unique")
        return self


class CaptureFilePayload(ReplayModel):
    path: str
    content_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size: int = Field(ge=0)
    mtime_ns: int = Field(ge=0)
    content_base64: str

    @field_validator("path")
    @classmethod
    def safe_relative_path(cls, value: str) -> str:
        if not value or value.startswith("/") or ".." in value.split("/"):
            raise ValueError("path must be project-relative")
        return value


class CaptureEnvelope(ReplayModel):
    schema_version: Literal["replay-capture-1.0"] = "replay-capture-1.0"
    record_id: str
    record_type: RecordKind
    source_sequence: int | None = Field(default=None, ge=0)
    source_timestamp: datetime | None = None
    captured_at: datetime
    project_root_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    codex_version: str
    session_id: str
    turn_id: str | None = None
    tool_use_id: str | None = None
    tool_name: str | None = None
    files: list[CaptureFilePayload] = Field(default_factory=list)
    skipped: list[SkippedPath] = Field(default_factory=list)
    partial: bool = False
    truncated: bool = False
    raw_tool_input: object | None = None
    raw_tool_response: object | None = None
    redaction_applied: bool = False
    gap_reason: str | None = None


class ReplaySession(ReplayModel):
    schema_version: Literal["replay-store-1.0"] = "replay-store-1.0"
    id: str
    created_at: datetime
    stopped_at: datetime | None = None
    status: SessionStatus
    project_root_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    codex_version: str
    raw_logging: bool = False
    limits: CaptureLimits
    import_source: ImportSource | None = Field(
        default=None,
        description="History provider for an imported read-only session.",
    )
    format_version: str | None = Field(
        default=None,
        description="Source format version reported by the history provider.",
    )
    source_file_sha256: str | None = Field(
        default=None,
        pattern=r"^[0-9a-f]{64}$",
        description="Digest of the local source log; its private path is never exported.",
    )
    history_state: Literal["active", "archived"] | None = Field(
        default=None,
        description="Whether an imported Codex rollout came from active or archived history.",
    )
    source_title: str | None = Field(
        default=None,
        description="Best-effort redacted sidebar title from the local Codex catalog.",
    )
    timeline_started_at: datetime | None = Field(
        default=None,
        description="Minimum captured time across imported records, independent of source order.",
    )
    timeline_ended_at: datetime | None = Field(
        default=None,
        description="Maximum captured time across imported records, independent of source order.",
    )
    injected_context_messages: int | None = Field(default=None, ge=0)
    missing_timestamp_fallbacks: int | None = Field(default=None, ge=0)
    out_of_order_steps: int | None = Field(default=None, ge=0)


class ReplayRecord(ReplayModel):
    schema_version: Literal["replay-store-1.0"] = "replay-store-1.0"
    id: str
    session_id: str
    sequence: int = Field(ge=1)
    source_identity: str
    source_offset: int = Field(ge=0)
    source_sequence: int | None = Field(default=None, ge=0)
    record_type: RecordKind | AgentRecordKind
    captured_at: datetime
    source_timestamp: datetime | None = None
    timestamp_inferred: bool = Field(
        default=False,
        description="Captured time is a fallback because the source timestamp was absent.",
    )
    provenance: str
    decision: AgentDecision | None = None
    codex_session_id: str | None = None
    codex_activity: CodexActivity | None = None
    observed_at: datetime | None = None
    completeness: Completeness
    attribution_status: AttributionStatus
    turn_id: str | None = None
    tool_use_id: str | None = None
    tool_name: str | None = None
    checkpoint_id: str | None = None
    manifest_id: str | None = None
    before_manifest_id: str | None = None
    after_manifest_id: str | None = None
    partial: bool = False
    truncated: bool = False
    redaction_applied: bool = False
    tool_input: object | None = None
    tool_response: object | None = None
    gap_reason: str | None = None
    observed_renames: dict[str, str] = Field(default_factory=dict)
    observed_paths: list[str] | None = None
    test_refs: list[str] = Field(default_factory=list)
    source_item_id: str | None = Field(
        default=None,
        description="Stable source-native item identity used for history deduplication.",
    )
    prompt_id: str | None = Field(
        default=None,
        description="Source-native user prompt identity, when the format provides one.",
    )
    prompt_text: str | None = Field(
        default=None,
        description="User prompt after typed secret redaction and before persistence.",
    )
    file_state: Literal[
        "unknown", "reconstructed_from_current_checkout_unverified"
    ] | None = Field(
        default=None,
        description=(
            "Whether history file bytes remain unknown or were derived by reversing a recorded "
            "patch from the current linked checkout."
        ),
    )
    edit_patch: str | None = Field(
        default=None,
        description="Source-provided edit patch after typed secret redaction.",
    )
    edit_command: str | None = Field(
        default=None,
        description="Source-provided file-writing command after typed secret redaction.",
    )
    redaction_types: list[str] | None = Field(
        default=None,
        description="Typed labels for secret classes redacted from imported evidence.",
    )

    @model_validator(mode="after")
    def validate_decision_provenance(self) -> ReplayRecord:
        if (self.record_type == AgentRecordKind.DECISION) != (self.decision is not None):
            raise ValueError("only decision records carry a decision")
        if self.decision is not None and (
            self.provenance != "agent_stated"
            or self.attribution_status != AttributionStatus.NOT_APPLICABLE
            or self.manifest_id is not None
            or self.before_manifest_id is not None
            or self.after_manifest_id is not None
            or self.test_refs
            or self.tool_response is not None
        ):
            raise ValueError("a decision must be agent-stated without observation evidence")
        return self

    @model_validator(mode="after")
    def validate_codex_provenance(self) -> ReplayRecord:
        if (self.provenance == CODEX_ROLLOUT_PROVENANCE) != (self.codex_session_id is not None):
            raise ValueError("Codex rollout records require an explicit Codex session ID")
        if self.codex_activity is not None and self.codex_session_id is None:
            raise ValueError("only Codex rollout records carry Codex activity")
        if self.codex_session_id is not None and (
            self.observed_at is None
            or self.attribution_status not in {AttributionStatus.UNKNOWN,
                                               AttributionStatus.NOT_APPLICABLE}
            or any((self.manifest_id, self.before_manifest_id, self.after_manifest_id))
            or self.test_refs
            or (self.prompt_text is not None and self.codex_activity != CodexActivity.USER_PROMPT)
        ):
            raise ValueError("Codex rollout activity must be separate from observation evidence")
        return self


class TestCounts(ReplayModel):
    passed: int | None = Field(default=None, ge=0)
    failed: int | None = Field(default=None, ge=0)
    errors: int | None = Field(default=None, ge=0)
    skipped: int | None = Field(default=None, ge=0)


class TestCaseEvidence(ReplayModel):
    node_id: str
    state: TestState


class StructuredTestEvidence(ReplayModel):
    schema_version: Literal["replay-store-1.0"] = "replay-store-1.0"
    id: str
    session_id: str
    observed_at: datetime
    state: TestState
    suite_scope: str
    source: Literal["structured_fixture", "version_tested_parser", "command_observation"]
    command_record_id: str | None = None
    command_exit_code: int | None = None
    associated_manifest_id: str | None = None
    association: TestAssociation = TestAssociation.NONE
    counts: TestCounts | None = None
    tests: list[TestCaseEvidence] = Field(default_factory=list)
    output_missing: bool = False
    partial: bool = False

    @model_validator(mode="after")
    def honest_command_evidence(self) -> StructuredTestEvidence:
        if self.source == "command_observation" and (self.counts is not None or self.tests):
            raise ValueError("command observations cannot contain structured pytest counts")
        if self.source == "command_observation" and self.state not in {
            TestState.NOT_OBSERVED,
            TestState.INCOMPLETE,
        }:
            raise ValueError("command observations cannot claim a test outcome")
        if (
            self.association
            in {
                TestAssociation.CONTENT_IDENTITY,
                TestAssociation.CONTROLLED_NO_WRITE,
            }
            and self.associated_manifest_id is None
        ):
            raise ValueError("verified test association requires a manifest identity")
        return self


class ChangedFileView(ReplayModel):
    path: str
    change: Literal["added", "modified", "deleted", "unchanged"]
    before_sha256: str | None = None
    after_sha256: str | None = None
    unified_diff: str | None = None
    renamed_from: str | None = None
    derived_from: Literal["recorded_patch"] | None = None
    file_state: Literal[
        "recorded", "reconstructed_from_current_checkout_unverified", "unknown"
    ] = "recorded"
    reconstruction_label: Literal[
        "reconstructed from current checkout (unverified)"
    ] | None = None
    before_text: str | None = None
    after_text: str | None = None
    lines_added: int | None = Field(default=None, ge=0)
    lines_removed: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def honest_reconstruction(self) -> ChangedFileView:
        reconstructed = self.file_state == "reconstructed_from_current_checkout_unverified"
        if reconstructed:
            if self.derived_from != "recorded_patch":
                raise ValueError("reconstructed files must identify recorded_patch provenance")
            if self.reconstruction_label is None:
                raise ValueError("reconstructed files require the unverified reconstruction label")
            if self.change == "added" and self.before_text is not None:
                raise ValueError("an added reconstructed file cannot have before text")
            if self.change == "deleted" and self.after_text is not None:
                raise ValueError("a deleted reconstructed file cannot have after text")
            if self.change == "modified" and (
                self.before_text is None or self.after_text is None
            ):
                raise ValueError("a modified reconstructed file requires before and after text")
            expected_before = (
                hashlib.sha256(self.before_text.encode("utf-8")).hexdigest()
                if self.before_text is not None
                else None
            )
            expected_after = (
                hashlib.sha256(self.after_text.encode("utf-8")).hexdigest()
                if self.after_text is not None
                else None
            )
            if self.before_sha256 != expected_before or self.after_sha256 != expected_after:
                raise ValueError("reconstructed file hashes must match exported text")
        elif self.reconstruction_label is not None:
            raise ValueError("only reconstructed files may carry a reconstruction label")
        return self


class TranscriptSpan(ReplayModel):
    id: str
    record_id: str
    sequence: int = Field(ge=1)
    kind: Literal["prompt", "agent_message", "command_output"]
    text: str
    start_offset: int = Field(default=0, ge=0)
    end_offset: int = Field(ge=0)
    redacted: bool = False
    truncated: bool = False

    @model_validator(mode="after")
    def valid_offsets(self) -> TranscriptSpan:
        if self.end_offset < self.start_offset or self.end_offset > len(self.text):
            raise ValueError("transcript span offsets must fall within text")
        if self.start_offset != 0 or self.end_offset != len(self.text):
            raise ValueError("exported transcript spans must cover their complete source text")
        return self


class ChangedSymbolView(ReplayModel):
    path: str
    qualified_name: str
    kind: str
    change: Literal["added", "modified", "deleted"]
    before_content_sha256: str | None = None
    after_content_sha256: str | None = None
    verified: bool


class TimelineEntry(ReplayModel):
    sequence: int
    record_id: str
    record_type: RecordKind | AgentRecordKind
    provenance: str | None = None
    decision: AgentDecision | None = None
    codex_session_id: str | None = None
    codex_activity: CodexActivity | None = None
    source_timestamp: datetime | None = None
    observed_at: datetime | None = None
    captured_at: datetime
    timestamp_inferred: bool = False
    completeness: Completeness
    attribution_status: AttributionStatus
    tool_name: str | None = None
    tool_use_id: str | None = None
    before_manifest_id: str | None = None
    after_manifest_id: str | None = None
    changed_files: list[ChangedFileView] = Field(default_factory=list)
    changed_symbols: list[ChangedSymbolView] = Field(default_factory=list)
    test_evidence: list[StructuredTestEvidence] = Field(default_factory=list)
    prompt_or_tool_evidence_redacted: bool = False
    gap_reason: str | None = None


class CheckpointFileView(ReplayModel):
    path: str
    content_sha256: str
    size: int
    text: str
    parse_ok: bool | None = None
    parse_error: str | None = None


class CheckpointView(ReplayModel):
    schema_version: Literal["replay-store-1.0"] = "replay-store-1.0"
    session_id: str
    sequence: int
    record: ReplayRecord
    selected_manifest_id: str | None
    files: list[CheckpointFileView]
    changed_files: list[ChangedFileView]
    changed_symbols: list[ChangedSymbolView]
    test_evidence: list[StructuredTestEvidence]
    limitations: list[str]


class ReplayExport(ReplayModel):
    schema_version: Literal["replay-export-1.0", "replay-export-1.1"] = (
        "replay-export-1.1"
    )
    exported_at: datetime
    session: ReplaySession
    records: list[ReplayRecord]
    manifests: list[SnapshotManifest]
    content_base64_by_sha256: dict[str, str]
    tests: list[StructuredTestEvidence]
    timeline: list[TimelineEntry]
    limitations: list[str]
    transcript_spans: list[TranscriptSpan] = Field(default_factory=list)

    @model_validator(mode="after")
    def derived_fields_require_v11(self) -> ReplayExport:
        has_derived_files = any(
            changed.derived_from is not None
            for entry in self.timeline
            for changed in entry.changed_files
        )
        if self.schema_version == "replay-export-1.0" and (
            has_derived_files or self.transcript_spans
        ):
            raise ValueError("derived file state and transcript spans require replay-export-1.1")
        span_ids = [span.id for span in self.transcript_spans]
        if len(span_ids) != len(set(span_ids)):
            raise ValueError("transcript span IDs must be unique")
        record_ids = {record.id for record in self.records}
        if any(span.record_id not in record_ids for span in self.transcript_spans):
            raise ValueError("transcript spans must reference an exported record")
        return self
