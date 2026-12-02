import { describe, expect, it } from 'vitest';
import { applyLiveReviewPage, type LiveReviewState } from '../spectate/useLiveReview';
import type { ReplayRecord } from '../replay/types';

const initial: LiveReviewState = {
  recording: null, generation: 0, cursor: 0, items: [], earlier: false, connection: 'starting',
};
const row = (sequence: number) => ({
  id: `committed-${sequence}`, sequence, session_id: 'one',
}) as ReplayRecord;

describe('committed live review', () => {
  it('retains an older selected checkpoint while new pages arrive and ignores repeats', () => {
    const opened = applyLiveReviewPage(initial, { type: 'reset', recording: 'one' }, null);
    const first = applyLiveReviewPage(opened, {
      type: 'page', recording: 'one', after: 0, records: [row(1)], changes: {},
    }, 1);
    const refreshed = applyLiveReviewPage(first, {
      type: 'page', recording: 'one', after: 0,
      records: Array.from({ length: 325 }, (_, index) => row(index + 1)), changes: {},
    }, 1);
    expect(refreshed.cursor).toBe(325);
    expect(refreshed.earlier).toBe(true);
    expect(refreshed.items[0].record.id).toBe('committed-1');
    expect(refreshed.items.filter(({ record }) => record.sequence === 1)).toHaveLength(1);
    expect(refreshed.items).toHaveLength(321);
  });

  it('rejects delayed pages and statuses from an earlier project', () => {
    const opened = applyLiveReviewPage(initial, { type: 'reset', recording: 'two' }, null);
    expect(applyLiveReviewPage(opened, {
      type: 'page', recording: 'one', after: 0, records: [row(1)], changes: {},
    }, null)).toBe(opened);
    expect(applyLiveReviewPage(opened, {
      type: 'status', recording: 'one', state: 'disconnected',
    }, null)).toBe(opened);
  });
  it('retains prompt identity and explicit turn completion when raw events roll out of view', () => {
    const opened = applyLiveReviewPage(initial, { type: 'reset', recording: 'one' }, null);
    const prompt = {
      ...row(1), codex_session_id: 'thread-one', turn_id: 'first',
      codex_activity: 'user_prompt' as const, prompt_text: 'Fix the tests', source_timestamp: null,
    };
    const end = (sequence: number, thread: string) => ({
      ...row(sequence), codex_session_id: thread, turn_id: 'first',
      codex_activity: 'turn_completed' as const, source_timestamp: null,
    });
    const next = applyLiveReviewPage(opened, {
      type: 'page', recording: 'one', after: 0,
      records: [prompt, end(2, 'other-thread'), end(3, 'thread-one'),
        ...Array.from({ length: 320 }, (_, index) => row(index + 4))],
      changes: {},
    }, null);
    expect(next.items[0].record.sequence).toBe(4);
    expect(next.prompts).toEqual([expect.objectContaining({
      id: prompt.id, ended: { sequence: 3, status: 'turn_completed', time: null },
    })]);
  });
});
