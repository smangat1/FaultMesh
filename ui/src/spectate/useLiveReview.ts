import { useEffect, useRef, useState } from 'react';
import type { LivePromptAnchor, LiveReviewEvent, LiveReviewPage, SpectateBridge } from './types';
import type { ChangedFileView, ReplayRecord } from '../replay/types';

export interface LiveItem {
  record: ReplayRecord;
  files: ChangedFileView[];
}

export interface LiveReviewState {
  recording: string | null;
  generation: number;
  cursor: number;
  items: LiveItem[];
  prompts?: LivePromptAnchor[];
  earlier: boolean;
  connection: 'starting' | 'connected' | 'disconnected' | 'complete';
}

const MAX_RECENT_RECORDS = 320;
const MAX_PROMPTS = 160;
const initial: LiveReviewState = {
  recording: null, generation: 0, cursor: 0, items: [], earlier: false, connection: 'starting',
};

export function pageItems(page: LiveReviewPage): LiveItem[] {
  return page.records.map((record) => ({ record, files: page.changes[record.sequence] ?? [] }));
}

export function applyLiveReviewPage(
  state: LiveReviewState, event: LiveReviewEvent, pinned: number | null,
): LiveReviewState {
  if (event.type === 'reset') return {
    ...initial, recording: event.recording, generation: state.generation + 1,
  };
  if (state.recording !== event.recording) return state;
  if (event.type === 'status') {
    return state.connection === event.state ? state : { ...state, connection: event.state };
  }
  const additions = pageItems(event).filter(({ record }) => record.sequence > state.cursor);
  if (!additions.length && event.after <= state.cursor && state.connection === 'connected') return state;
  const anchors = additions.flatMap(({ record }): LivePromptAnchor[] => record.codex_activity === 'user_prompt'
    ? [{ id: record.id, sequence: record.sequence, thread: record.codex_session_id ?? null,
      turn: record.turn_id, text: record.prompt_text ?? '', time: record.source_timestamp }] : []);
  let prompts = anchors.length || event.prompts?.length
    ? [...(state.prompts ?? []), ...(event.prompts ?? []), ...anchors].slice(-MAX_PROMPTS)
    : state.prompts;
  for (const { record } of additions) {
    const status = record.codex_activity;
    if (!record.turn_id || !prompts || (status !== 'turn_completed' && status !== 'turn_interrupted')) continue;
    prompts = prompts.map((prompt) => prompt.thread === record.codex_session_id && prompt.turn === record.turn_id
      && prompt.sequence < record.sequence
      ? { ...prompt, ended: { sequence: record.sequence, status, time: record.source_timestamp } } : prompt);
  }
  const items = [...state.items, ...additions];
  const recent = items.slice(-MAX_RECENT_RECORDS);
  const selected = pinned === null || recent.some(({ record }) => record.sequence === pinned)
    ? undefined : items.find(({ record }) => record.sequence === pinned);
  return {
    ...state,
    connection: 'connected',
    cursor: Math.max(state.cursor, event.after, additions[additions.length - 1]?.record.sequence ?? 0),
    items: selected ? [selected, ...recent] : recent,
    prompts,
    earlier: state.earlier || event.after > state.cursor || items.length > MAX_RECENT_RECORDS,
  };
}

export function useLiveReview(bridge: SpectateBridge | undefined, saved = false) {
  const [state, setState] = useState(initial);
  const pinned = useRef<number | null>(null);
  useEffect(() => bridge?.onLiveReview?.((event) => {
    if (saved !== Boolean(event.saved)) return;
    if (event.type === 'reset') pinned.current = null;
    const selection = pinned.current;
    setState((previous) => applyLiveReviewPage(previous, event, selection));
  }), [bridge, saved]);
  return { state, pinned };
}
