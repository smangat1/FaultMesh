import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LiveReviewWorkspace } from '../components/replay/LiveReviewWorkspace';
import { activityTotals, implementationActivity } from '../replay/implementationActivity';
import type { ChangedFileView, ReplayRecord, TimelineEntry } from '../replay/types';
import type { LiveReviewState } from '../spectate/useLiveReview';
import type { SpectateBridge } from '../spectate/types';

const time = '2025-05-16T13:30:00Z';
const makeRecord = (sequence: number, fields: Partial<ReplayRecord> = {}) => ({
  id: `record-${sequence}`, sequence, session_id: 'recording', captured_at: time,
  source_timestamp: time, codex_session_id: 'codex-1', turn_id: 'turn-one',
  completeness: 'complete', record_type: 'checkpoint', provenance: 'codex_rollout',
  ...fields,
}) as ReplayRecord;
const changed = (path: string): ChangedFileView => ({
  path, change: 'modified', before_sha256: null, after_sha256: null, unified_diff: null,
  lines_added: 2, lines_removed: 1,
});
const toEntry = (record: ReplayRecord, files: ChangedFileView[] = []): TimelineEntry => ({
  sequence: record.sequence, record_type: record.record_type, record_id: record.id, captured_at: time,
  provenance: record.provenance, changed_files: files, changed_symbols: [], test_evidence: [],
  completeness: record.completeness, attribution_status: 'unknown', tool_name: record.tool_name,
  tool_use_id: record.tool_use_id, before_manifest_id: null, after_manifest_id: null,
  gap_reason: null, prompt_or_tool_evidence_redacted: false,
});

describe('implementation overview', () => {
  it('counts repeated files once, reports cumulative observed lines, and preserves command failure evidence', () => {
    const records = [
      makeRecord(1, { codex_activity: 'user_prompt', prompt_text: 'Fix test' }),
      makeRecord(2, { codex_activity: 'edit_patch' }),
      makeRecord(3, { provenance: 'filesystem_observation' }),
      makeRecord(4, { provenance: 'filesystem_observation' }),
      makeRecord(5, { codex_activity: 'tool_call', tool_use_id: 'test-1',
        tool_input: { command: 'pytest tests/test_calc.py' } }),
      makeRecord(6, { codex_activity: 'tool_result', tool_use_id: 'test-1',
        tool_response: { exit_code: 1, aggregated_output: 'AssertionError' } }),
      makeRecord(7, { codex_activity: 'agent_message', tool_name: 'FinalAnswer', tool_response: 'Fixed the calculation.' }),
    ];
    const groups = implementationActivity(records.map((record, index) => toEntry(record,
      [1, 2, 3].includes(index) ? [changed('src/calc.py')] : [])), (sequence) => records[sequence - 1], []);
    expect(groups.map(({ title }) => title)).toEqual([
      'Modified calc.py', 'Modified calc.py (2 revisions)', 'Test command failed', 'Agent’s final message',
    ]);
    expect(groups[1].events.map(({ entry }) => entry.sequence)).toEqual([3, 4]);
    expect(groups[2].events[0].command).toBe('pytest tests/test_calc.py');
    expect(groups[2].events[0].exit).toBe(1);
    expect(activityTotals(groups)).toMatchObject({ paths: 1, added: 4, removed: 2, failures: 1, tests: 1 });
  });

  it('freezes a file while live activity advances and reopens older activity by a bounded read', async () => {
    const prompt = makeRecord(1, { codex_activity: 'user_prompt', prompt_text: 'Fix the calculator' });
    const observation = makeRecord(2, { provenance: 'filesystem_observation', codex_session_id: null });
    const revision = makeRecord(4, { provenance: 'filesystem_observation', codex_session_id: null });
    const state: LiveReviewState = {
      recording: 'recording', generation: 1, cursor: 2, earlier: false, connection: 'connected',
      prompts: [{ id: prompt.id, sequence: 1, thread: 'codex-1', turn: 'turn-one', text: 'Fix the calculator', time }],
      items: [{ record: prompt, files: [] }, { record: observation, files: [changed('src/calc.py')] }],
    };
    const readLiveFile = vi.fn(async (_recording: string, sequence: number) => ({
      before: null, after: null, source: null, sourceLabel: 'Recorded source',
      patch: `@@ -1 +1 @@\n-old\n+version ${sequence}`, changedAt: sequence, renamedFrom: null,
    }));
    const bridge: SpectateBridge = {
      chooseProjectFolder: vi.fn(), startWatch: vi.fn(), stopWatch: vi.fn(), onSpectateEvent: vi.fn(),
      readLiveFile,
      readEarlierActivity: vi.fn(async () => ({
        type: 'page' as const, recording: 'recording', after: 0, records: [prompt, observation],
        changes: { 2: [changed('src/calc.py')] },
      })),
    };
    const props = { project: 'test', bridge, watching: true, statusNote: null, onBack: vi.fn(),
      desktopTarget: { thread: 'codex-1', prompt: 1 } };
    const { rerender } = render(<LiveReviewWorkspace {...props} state={state} />);
    expect(screen.getByRole('heading', { name: 'Fix the calculator' })).toBeDefined();
    expect(screen.queryByRole('region', { name: 'Historical code' })).toBeNull();
    fireEvent.click(screen.getByTestId('implementation-event-2'));
    fireEvent.click(within(screen.getByLabelText('Implementation event')).getByRole('button', { name: /src\/calc.py/ }));
    expect((await screen.findByTestId('review-patch')).textContent).toContain('version 2');
    const later: LiveReviewState = { ...state, cursor: 4, earlier: true,
      items: [{ record: revision, files: [changed('src/calc.py')] }] };
    rerender(<LiveReviewWorkspace {...props} state={later} />);
    expect(screen.getByTestId('live-review-status').textContent).toBe('Review paused');
    expect(screen.getByTestId('live-review-new-activity').textContent).toContain('2 new');
    expect(screen.getByTestId('review-patch').textContent).toContain('version 2');
    expect(readLiveFile).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Return to live' }));
    expect(screen.getByTestId('implementation-event-4')).toBeDefined();
    expect(screen.queryByTestId('implementation-event-2')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Earlier activity' }));
    await waitFor(() => expect(screen.getByTestId('implementation-event-2')).toBeDefined());
    expect(bridge.readEarlierActivity).toHaveBeenCalledWith('recording', 4, 12, undefined);
    expect(screen.queryByTestId('implementation-event-4')).toBeNull();
  });
});
