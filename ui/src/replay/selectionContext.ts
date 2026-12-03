import type { editor } from 'monaco-editor';
import type { ActivityEvent, ActivityGroup } from './implementationActivity';
import type { CodeRange, ReviewChange } from './reviewEvidence';
import type { ReplayRecord } from './types';

type Range = Omit<CodeRange, 'sha256'>;

export type ReviewActivityContext = {
  label: string;
  objective?: string;
  objectivePreview?: boolean;
  publicStatement?: string;
  test?: string;
  revisions?: string;
};

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function boundedExcerpt(text: string, limit = 380): string {
  return text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}…`;
}

export function selectedLastLine(range: Range): number {
  return Math.max(range.start_line, range.end_line - (range.end_column === 1 ? 1 : 0));
}

export function recordedActivityContext(
  active: ActivityEvent,
  prompt: { text: string | null; record: ReplayRecord | null; preview?: boolean },
  groups: readonly ActivityGroup[],
  versions: readonly ReviewChange[],
): ReviewActivityContext {
  const sequence = active.entry.sequence;
  const record = active.record;
  const scope = record?.turn_id ? record : prompt.record;
  const matchingPrompt = !record?.turn_id || !prompt.record?.turn_id
    || (record.turn_id === prompt.record.turn_id
      && record.codex_session_id === prompt.record.codex_session_id);
  const context: ReviewActivityContext = {
    label: active.entry.provenance === 'filesystem_observation' ? 'Observed file change'
      : active.files.some((file) => file.derived_from === 'recorded_patch') ? 'Recorded edit patch'
        : active.kind === 'change' ? 'Recorded file change' : 'Recorded activity',
    objective: prompt.text && matchingPrompt ? boundedExcerpt(prompt.text) : undefined,
    objectivePreview: prompt.preview,
  };
  const previous = versions.findIndex((version) => version.sequence === sequence);
  if (previous >= 0) {
    const revisions = [
      versions[previous - 1] && `Earlier checkpoint #${versions[previous - 1].sequence}`,
      versions[previous + 1] && `Later checkpoint #${versions[previous + 1].sequence}`,
    ].filter(Boolean);
    if (revisions.length) context.revisions = revisions.join(' · ');
  }
  const test = active.entry.test_evidence.find((item) => (
    item.command_record_id === record?.id || (item.associated_manifest_id &&
      ['content_identity', 'controlled_no_write'].includes(item.association) &&
      [active.entry.before_manifest_id, active.entry.after_manifest_id].includes(item.associated_manifest_id))
  ) && !['not_observed', 'incomplete'].includes(item.state));
  if (test) context.test = `Checkpoint-linked test result · ${test.state}${test.partial ? ' (partial)' : ''}`;
  if (!scope?.turn_id) return context;

  for (let index = groups.length - 1; index >= 0; index -= 1) {
    for (const event of groups[index].events.slice(-32).reverse()) {
      if (!event.record || event.entry.sequence > sequence || event.entry.sequence < sequence - 32
        || event.record.session_id !== scope.session_id || event.record.turn_id !== scope.turn_id
        || event.record.codex_session_id !== scope.codex_session_id) continue;
      const agentSpan = event.spans.find((span) => span.kind === 'agent_message');
      if (!context.publicStatement && !event.record.decision
        && (agentSpan || ['agent_message', 'plan'].includes(event.record.codex_activity ?? ''))) {
        const text = agentSpan?.text ?? (typeof event.record.tool_response === 'string' ? event.record.tool_response : null);
        if (text) context.publicStatement = boundedExcerpt(text);
      }
      if (!context.test && event.test && event.exit !== null) {
        context.test = `Same turn · test command exited with code ${event.exit}`;
      }
      if (context.test && context.publicStatement) return context;
    }
    if (groups[index].events[0].entry.sequence < sequence - 32) break;
  }
  return context;
}

export function patchSelectionContext(lines: readonly string[], range: Range) {
  const first = range.start_line - 1;
  const last = selectedLastLine(range) - 1;
  let hunk = first;
  while (hunk > 0 && !lines[hunk]?.startsWith('@@')) hunk -= 1;
  const header = lines[hunk]?.startsWith('@@') ? lines[hunk] : undefined;
  const withinLimit = last - first < 32;
  const markers = new Set(lines.slice(first, Math.min(last + 1, first + 32)).filter(Boolean).map((line) => line[0]));
  const kind = withinLimit && markers.size === 1 && markers.has('+') ? 'Added'
    : withinLimit && markers.size === 1 && markers.has('-') ? 'Removed' : 'Recorded';
  const heading = header && HUNK_HEADER.exec(header);
  const oldLines: number[] = [];
  const newLines: number[] = [];
  if (heading && withinLimit) {
    let oldPos = Number(heading[1]);
    let newPos = Number(heading[2]);
    for (let index = hunk + 1; index <= last; index += 1) {
      const marker = lines[index]?.[0];
      if (marker === '@') {
        oldLines.length = 0;
        newLines.length = 0;
        break;
      }
      if (marker === '-' || marker === ' ') {
        if (index >= first && oldPos > 0) oldLines.push(oldPos);
        oldPos += 1;
      }
      if (marker === '+' || marker === ' ') {
        if (index >= first && newPos > 0) newLines.push(newPos);
        newPos += 1;
      }
    }
  }
  const lineLabel = (side: string, values: number[]) => values.length
    ? `${side} ${values[0]}${values.length > 1 ? `–${values[values.length - 1]}` : ''}` : '';
  const mapping = [lineLabel('Before', oldLines), lineLabel('After', newLines)].filter(Boolean).join(' · ');
  return {
    kind,
    mapping,
    header: header ? boundedExcerpt(header, 120) : undefined,
    excerpt: boundedExcerpt(lines.slice(first, Math.min(last + 1, first + 24)).join('\n'), 420),
  };
}

export function diffCounterpart(
  range: Range, changes: readonly editor.ILineChange[] | null, other: editor.ITextModel,
): { label: string; text: string } | null {
  const before = range.side === 'before';
  const last = selectedLastLine(range);
  const overlapping = changes?.filter((change) => {
    const start = before ? change.originalStartLineNumber : change.modifiedStartLineNumber;
    const end = before ? change.originalEndLineNumber : change.modifiedEndLineNumber;
    return end > 0 && range.start_line <= end && last >= start;
  });
  if (overlapping?.length !== 1) return null;
  const change = overlapping[0];
  const start = before ? change.modifiedStartLineNumber : change.originalStartLineNumber;
  const end = before ? change.modifiedEndLineNumber : change.originalEndLineNumber;
  const label = before ? 'Corresponding recorded change · after' : 'Corresponding recorded change · before';
  if (end === 0) return { label, text: 'The corresponding range is empty.' };
  const count = Math.min(end - start + 1, 12);
  const text = Array.from({ length: count }, (_, offset) => other.getLineContent(start + offset)).join('\n');
  return { label, text: boundedExcerpt(end - start + 1 > count ? text + '\n…' : text, 420) };
}
