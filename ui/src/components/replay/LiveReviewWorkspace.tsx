import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReplayPromptGroup } from '../../adapter/replayAdapter';
import type { ReplayRecord, TimelineEntry } from '../../replay/types';
import type { LivePromptAnchor, SpectateBridge } from '../../spectate/types';
import { pageItems, type LiveItem, type LiveReviewState } from '../../spectate/useLiveReview';
import type { LiveTarget } from './DesktopSidebar';
import { ImplementationReview } from './ImplementationReview';

type Props = {
  project: string;
  state: LiveReviewState;
  bridge: SpectateBridge;
  watching: boolean;
  statusNote: string | null;
  onBack: () => void;
  desktopTarget?: LiveTarget;
  saved?: boolean;
  onReturnLive?: () => void;
};

type Frozen = { items: LiveItem[]; prompts: LivePromptAnchor[]; cursor: number };
type HistoryPage = { items: LiveItem[]; before: number; previous: number[] };

const EMPTY_PROMPTS: LivePromptAnchor[] = [];
const EMPTY_ITEMS: LiveItem[] = [];
const HISTORY_PAGE_SIZE = 12;
const OVERVIEW_PAGE_SIZE = 48;

function promptBounds(prompts: LivePromptAnchor[], target: LiveTarget | undefined) {
  if (target?.projectActivity) return { thread: null, anchor: undefined, end: undefined };
  const thread = target?.thread ?? prompts[0]?.thread ?? null;
  const inThread = prompts.filter((prompt) => prompt.thread === thread);
  const anchor = target?.prompt == null ? inThread[inThread.length - 1] : inThread.find((prompt) => prompt.sequence === target.prompt);
  const next = anchor ? inThread.find((prompt) => prompt.sequence > anchor.sequence)?.sequence : undefined;
  const end = anchor?.ended ? Math.min(next ?? Infinity, anchor.ended.sequence + 1) : next;
  return { thread, anchor, end };
}

function activityAdapter(items: LiveItem[], thread: string | null, anchor?: LivePromptAnchor, end?: number) {
  const entries: TimelineEntry[] = [];
  const records = new Map<number, ReplayRecord>();
  const bySequence = new Map<number, TimelineEntry>();
  for (const { record, files } of items) {
    if (thread && record.codex_session_id && record.codex_session_id !== thread) continue;
    if (anchor && record.sequence < anchor.sequence || end !== undefined && record.sequence >= end) continue;
    records.set(record.sequence, record);
    const entry: TimelineEntry = {
      sequence: record.sequence, record_id: record.id, record_type: record.record_type,
      provenance: record.provenance, captured_at: record.captured_at,
      completeness: record.completeness, attribution_status: record.attribution_status,
      tool_name: record.tool_name, tool_use_id: record.tool_use_id,
      before_manifest_id: record.before_manifest_id, after_manifest_id: record.after_manifest_id,
      changed_files: files, changed_symbols: [], test_evidence: [], gap_reason: record.gap_reason,
      prompt_or_tool_evidence_redacted: record.redaction_applied,
    };
    entries.push(entry);
    bySequence.set(entry.sequence, entry);
  }
  return { entries, adapter: {
    getRecordForSequence: (sequence: number) => records.get(sequence) ?? null,
    getTimelineEntry: (sequence: number) => bySequence.get(sequence) ?? null,
    getTranscriptSpans: () => [],
    getManifests: () => [],
    getStoredContent: () => null,
  } };
}

function turnEvidence(items: LiveItem[], anchor: LivePromptAnchor | undefined, watching: boolean) {
  if (!anchor?.turn) return { status: 'Agent status unavailable' };
  if (anchor.ended) {
    const status = anchor.ended.status === 'turn_completed' ? 'Agent turn completed' : 'Agent turn interrupted';
    const seconds = anchor.time && anchor.ended.time
      ? Math.floor((Date.parse(anchor.ended.time) - Date.parse(anchor.time)) / 1000) : -1;
    return { status, elapsed: seconds >= 0 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s elapsed` : undefined };
  }
  let lifecycle: ReplayRecord | undefined;
  for (const { record } of items) {
    if (record.codex_session_id !== anchor.thread || record.turn_id !== anchor.turn) continue;
    if (record.codex_activity === 'turn_started' || record.codex_activity === 'turn_completed'
      || record.codex_activity === 'turn_interrupted') lifecycle = record;
  }
  if (!lifecycle) return { status: 'Agent status unavailable' };
  const status = lifecycle.codex_activity === 'turn_completed' ? 'Agent turn completed'
    : lifecycle.codex_activity === 'turn_interrupted' ? 'Agent turn interrupted'
      : watching ? 'Agent working' : 'Agent was working when viewing stopped';
  const start = anchor.time ? Date.parse(anchor.time) : NaN;
  const end = lifecycle.codex_activity === 'turn_started'
    ? Date.now() : lifecycle.source_timestamp ? Date.parse(lifecycle.source_timestamp) : NaN;
  const seconds = Math.floor((end - start) / 1000);
  return { status, elapsed: seconds >= 0 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s elapsed` : undefined };
}

export function LiveReviewWorkspace({ project, state, bridge, watching, statusNote, onBack, desktopTarget, saved, onReturnLive }: Props) {
  const [frozen, setFrozen] = useState<Frozen | null>(null);
  const [history, setHistory] = useState<HistoryPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [fullPrompt, setFullPrompt] = useState<{ sequence: number; text: string | null }>();
  const request = useRef(0);
  useEffect(() => () => { request.current += 1; }, []);

  const prompts = frozen?.prompts ?? state.prompts ?? EMPTY_PROMPTS;
  const { thread, anchor, end } = useMemo(() => promptBounds(prompts, desktopTarget), [prompts, desktopTarget]);
  const recent = frozen?.items ?? state.items;
  const startsAt = recent[0]?.record.sequence ?? 1;
  const needsOlder = end !== undefined && startsAt >= end;
  const items = history?.items ?? (needsOlder ? EMPTY_ITEMS : recent);
  const { entries, adapter } = useMemo(() => activityAdapter(items, thread, anchor, end), [items, thread, anchor, end]);
  const promptInWindow = anchor ? recent.find(({ record }) => record.sequence === anchor.sequence)?.record : null;
  const promptSequence = anchor?.sequence;
  useEffect(() => {
    const read = bridge.readEarlierActivity;
    if (promptInWindow || !state.recording || promptSequence === undefined || !read) return;
    let active = true;
    void read(state.recording, promptSequence + 1, 1, saved).then((page) => {
      const record = page.records[0];
      if (active && record?.codex_activity === 'user_prompt' && record.sequence === promptSequence) {
        setFullPrompt({ sequence: promptSequence, text: record.prompt_text ?? null });
      }
    }, () => {});
    return () => { active = false; };
  }, [bridge, state.recording, promptSequence, Boolean(promptInWindow), saved]);

  const prompt: ReplayPromptGroup | null = anchor ? {
    id: anchor.id, promptText: promptInWindow ? promptInWindow.prompt_text ?? null
      : fullPrompt?.sequence === anchor.sequence ? fullPrompt.text : anchor.text,
    startSequence: anchor.sequence, endSequence: end === undefined ? state.cursor : end - 1,
    grouping: 'prompt_turn', fileChangingSequences: [], changedFiles: [], testEvidence: [],
  } : null;
  const previewOnly = Boolean(anchor?.text && !promptInWindow && fullPrompt?.sequence !== anchor.sequence);
  const latestAnchor = state.prompts?.find((prompt) => prompt.id === anchor?.id) ?? anchor;
  const latestTurn = turnEvidence(state.items, latestAnchor, watching && state.connection === 'connected');
  const life = latestTurn.status === 'Agent status unavailable'
    ? turnEvidence(items, anchor, false) : latestTurn;
  const markFrozen = useCallback(() => {
    setFrozen((previous) => previous ?? { items: state.items, prompts: state.prompts ?? EMPTY_PROMPTS, cursor: state.cursor });
  }, [state.items, state.prompts, state.cursor]);
  const loadFile = useCallback((sequence: number, path: string) => {
    if (!bridge.readLiveFile || !state.recording) return Promise.reject(new Error('No recording'));
    return bridge.readLiveFile(state.recording, sequence, path, saved);
  }, [bridge, state.recording, saved]);

  const readHistory = useCallback(async (before: number, previous: number[], limit = HISTORY_PAGE_SIZE) => {
    const read = bridge.readEarlierActivity;
    const recording = state.recording;
    if (!read || !recording) return;
    const current = ++request.current;
    setLoading(true);
    setError(false);
    try {
      const page = await read(recording, before, limit, saved).catch((error) => {
          if (limit === HISTORY_PAGE_SIZE || current !== request.current) throw error;
          return read(recording, before, HISTORY_PAGE_SIZE, saved);
        });
      if (current === request.current) setHistory({ before, items: pageItems(page), previous });
    } catch {
      if (current === request.current) setError(true);
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [bridge, state.recording, saved]);

  useEffect(() => {
    if (needsOlder && end !== undefined) void readHistory(end, [], OVERVIEW_PAGE_SIZE);
  }, [needsOlder, end, readHistory, refresh]);

  function resume() {
    request.current += 1;
    setFrozen(null);
    setHistory(null);
    setError(false);
    setLoading(false);
    setRefresh((value) => value + 1);
    onReturnLive?.();
  }

  const firstShown = items[0]?.record.sequence ?? startsAt;
  const hasEarlier = firstShown > (anchor?.sequence ?? 1);
  const partial = hasEarlier || Boolean(history && history.before - 1 < (end === undefined ? (frozen?.cursor ?? state.cursor) : end - 1));
  const additions = frozen ? Math.max(0, state.cursor - frozen.cursor) : 0;

  return <section className="live-review" aria-label="Live review" data-testid="live-review">
    <header className="implementation-bar">
      {!desktopTarget && <button type="button" onClick={onBack}>Back to sessions</button>}
      {!desktopTarget && <strong>{project}</strong>}
      <span role="status" data-testid="live-review-status">
        {saved ? state.connection === 'disconnected' ? 'Saved recording connection interrupted' : 'Saved recording'
          : !watching ? 'Recording stopped' : state.connection === 'disconnected' ? 'Recording connection interrupted'
            : frozen ? 'Review paused' : 'Following live'}
      </span>
      {frozen && additions > 0 && <span data-testid="live-review-new-activity">{additions} new {additions === 1 ? 'activity record' : 'activity records'}</span>}
      <span className="implementation-sr-only" data-testid="live-review-newest">Latest #{state.cursor}</span>
      <span className="implementation-bar-spacer" />
      {frozen ? <button type="button" className="desktop-action desktop-action-primary" onClick={resume}>
        {watching ? 'Return to live' : 'Review latest'}
      </button> : watching && <button type="button" className="desktop-action" onClick={markFrozen}>Pause review</button>}
    </header>
    {statusNote && <p className="implementation-notice" role="status">{statusNote}</p>}
    <ImplementationReview
      key={`${anchor?.id ?? 'project'}:${refresh}`}
      adapter={adapter} entries={entries} prompt={prompt}
      status={desktopTarget?.projectActivity ? 'Project recording' : life.status} elapsed={life.elapsed}
      includePrompts={desktopTarget?.projectActivity}
      partial={partial} promptPreview={previewOnly} projectObservations onInspect={markFrozen}
      loadFile={loadFile}
      explainSelection={bridge.explainCode && state.recording ? (range, requestId) => bridge.explainCode!({
        ...range, source: 'store', recording: state.recording!, prompt_sequence: anchor?.sequence ?? null,
      }, requestId) : undefined}
      prepareQuestion={bridge.contextQuestion && state.recording ? (range) => bridge.contextQuestion!({
        ...range, source: 'store', recording: state.recording!, prompt_sequence: anchor?.sequence ?? null,
      }) : undefined}
      pagination={<div className="implementation-pages">
        {hasEarlier && bridge.readEarlierActivity && <button type="button" className="desktop-action"
          disabled={loading} onClick={() => {
            markFrozen();
            void readHistory(firstShown, history ? [...history.previous, history.before] : []);
          }}>Earlier activity</button>}
        {history && (history.previous.length > 0 || !needsOlder) && <button type="button" className="desktop-action" disabled={loading}
          onClick={() => {
            const newer = history.previous[history.previous.length - 1];
            if (newer !== undefined) {
              void readHistory(newer, history.previous.slice(0, -1),
                needsOlder && newer === end ? OVERVIEW_PAGE_SIZE : HISTORY_PAGE_SIZE);
            } else if (needsOlder && end !== undefined) void readHistory(end, [], OVERVIEW_PAGE_SIZE);
            else setHistory(null);
          }}>Later activity</button>}
        {loading && <span role="status">Loading activity…</span>}
        {error && <span role="alert">Earlier activity could not be loaded. Try again.</span>}
      </div>}
    />
  </section>;
}
