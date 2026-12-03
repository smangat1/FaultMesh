import type { ReplayAdapter } from '../adapter/replayAdapter';
import type { ChangedFileView, TimelineEntry } from './types';

export interface ReviewChange {
  sequence: number;
  file: ChangedFileView;
  original?: ChangedFileView;
}

export interface FileEvidence {
  before: string | null;
  after: string | null;
  source: string | null;
  sourceLabel: string;
  sourceVerified?: boolean;
  patch: string | null;
  changedAt: number | null;
  renamedFrom: string | null;
}

export type CodeRange = {
  path: string; side: 'before' | 'after' | 'patch'; sha256: string; sequence: number;
  start_line: number; start_column: number; end_line: number; end_column: number;
};

export type CodeSelectionRequest = CodeRange & {
  source: 'store' | 'history'; recording: string; prompt_sequence: number | null;
  tool?: 'codex' | 'claude_code';
};

export type CodeSelectionResponse =
  | { status: 'explained'; text: string; model: string; cached: boolean;
      input_tokens: number | null; output_tokens: number | null }
  | { status: 'unavailable'; message: string; refresh_model_status?: boolean }
  | { status: 'failed' | 'timed_out' | 'cancelled'; message: string }
  | { superseded: true };

export type ContextQuestionResponse =
  | { status: 'ready'; question: string }
  | { status: 'unavailable'; message: string };

export type CodeExplanationStage = 'queued' | 'preparing' | 'starting' | 'generating' | 'cancelling';

export function indexReviewChanges(entries: TimelineEntry[]) {
  const files = new Map<string, ReviewChange[]>();
  for (const entry of entries) {
    const renamedPaths = new Set(entry.changed_files.flatMap((file) => file.renamed_from ? [file.renamed_from] : []));
    for (const file of entry.changed_files) {
      if (file.change === 'deleted' && renamedPaths.has(file.path) && !files.has(file.path)) continue;
      const original = file.renamed_from
        ? entry.changed_files.find((candidate) => candidate.path === file.renamed_from && candidate.change === 'deleted')
        : undefined;
      const changes = files.get(file.path) ?? [];
      changes.push({ sequence: entry.sequence, file, original });
      files.set(file.path, changes);
    }
  }
  return files;
}

export function changeAtCheckpoint(changes: ReviewChange[], sequence: number) {
  for (let index = changes.length - 1; index >= 0; index--) {
    if (changes[index].sequence <= sequence) return changes[index];
  }
  return undefined;
}

export function fileEvidence(
  adapter: Pick<ReplayAdapter, 'getRecordForSequence' | 'getTimelineEntry'
    | 'getManifests' | 'getStoredContent'>,
  path: string,
  sequence: number,
  change: ReviewChange | undefined,
): FileEvidence {
  const entry = adapter.getTimelineEntry(sequence);
  const record = adapter.getRecordForSequence(sequence);
  const manifestId = entry?.after_manifest_id || record?.manifest_id || entry?.before_manifest_id;
  const snapshot = adapter.getManifests().find((manifest) => manifest.id === manifestId);
  const stored = snapshot?.files.find((file) => file.path === path);
  const snapshotText = adapter.getStoredContent(stored?.content_sha256);
  const result: FileEvidence = {
    before: null, after: null, source: snapshotText,
    sourceLabel: 'Recorded source', patch: null, changedAt: null, renamedFrom: null,
  };
  if (snapshot?.skipped?.some((item) => (
    item.path === '.' || item.path === path || path.startsWith(`${item.path}/`)
  ))) {
    return { ...result, source: null };
  }
  if (!change) return result;

  const { file, original } = change;
  // An independently captured snapshot takes priority over older change evidence.
  if (change.sequence !== sequence && snapshotText !== null && stored?.content_sha256 !== file.after_sha256) {
    return result;
  }

  const changeRecord = adapter.getRecordForSequence(change.sequence);
  const patch = file.unified_diff;
  result.patch = patch && patch !== changeRecord?.edit_command ? patch : null;
  result.changedAt = change.sequence;
  result.renamedFrom = file.renamed_from || null;
  const captured = (version: ChangedFileView) => (
    version.file_state === 'recorded' || (!version.file_state && !version.derived_from)
  );
  if (!captured(file)) return result;

  const beforeFile = original || file;
  result.before = captured(beforeFile) ? adapter.getStoredContent(beforeFile.before_sha256) : null;
  result.after = adapter.getStoredContent(file.after_sha256);
  if (file.change === 'added' && !file.renamed_from && result.after !== null) result.before = '';
  if (file.change === 'deleted' && result.before !== null) result.after = '';
  if (file.change === 'deleted' || (result.after === null && result.before !== null)) {
    result.source = result.before;
    result.sourceLabel = 'Recorded source before change';
  } else {
    result.source = result.after ?? result.source;
  }
  return result;
}
