import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Folder, MessageSquare, RefreshCw, Search, Terminal } from 'lucide-react';
import type {
  HistoryPromptSummary, HistorySearchSession, HistorySession, SavedReview, SpectateBridge,
} from '../../spectate/types';
import type { LiveReviewState } from '../../spectate/useLiveReview';
import { promptTitle } from '../../replay/promptTitle';

export type SessionTarget = {
  id: string;
  tool: string;
  project: string;
  title: string;
  source: 'history' | 'replay_store';
};

export type LiveTarget = { thread: string | null; prompt: number | null; projectActivity?: boolean };

type Props = {
  bridge: SpectateBridge;
  selected: SessionTarget | null;
  activePrompt: number | null;
  onSession: (target: SessionTarget) => void;
  onPrompt: (target: SessionTarget, sequence?: number) => void;
  live: LiveReviewState;
  liveProject: string;
  watching: boolean;
  liveOpen: boolean;
  liveTarget: LiveTarget;
  onLive: (target: LiveTarget) => void;
  savedView?: { id: string; target: LiveTarget; prompts: LiveReviewState['prompts'] } | null;
  onSaved?: (recording: SavedReview, target: LiveTarget) => void;
};

type PromptState = { digest?: string; prompts?: HistoryPromptSummary[]; error?: string };
const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
const displayTime = (value: string) => Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : '';
const countLabel = (count: number | null) => count === null ? 'Prompts unavailable'
  : `${count} ${count === 1 ? 'prompt' : 'prompts'}`;

function targetFor(session: HistorySession): SessionTarget {
  const recorded = session.source_title?.trim();
  const fallback = `Session · ${displayTime(session.started_at || session.ended_at) || 'Recorded'}`;
  return {
    id: session.session_id, tool: session.tool, project: session.project_display_name,
    title: promptTitle(recorded && !/^untitled(?: session)?$/i.test(recorded) ? recorded
      : session.first_prompt_preview || session.catalog_first_user_message_preview, fallback),
    source: 'history',
  };
}

export function DesktopSidebar({
  bridge, selected, activePrompt, onSession, onPrompt,
  live, liveProject, watching, liveOpen, liveTarget, onLive,
  savedView, onSaved,
}: Props) {
  const [sessions, setSessions] = useState<HistorySession[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [indexes, setIndexes] = useState<Record<string, PromptState>>({});
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<{ query: string; rows: HistorySearchSession[]; error?: boolean }>();
  const [refreshKey, setRefreshKey] = useState(0);
  const [saved, setSaved] = useState<SavedReview[]>([]);
  const [savedError, setSavedError] = useState(false);
  const [savedOpen, setSavedOpen] = useState(false);

  useEffect(() => {
    let active = true;
    setStatus('loading');
    void bridge.listHistory?.().then(({ sessions }) => {
      if (!active) return;
      setSessions(sessions);
      setStatus('ready');
    }, () => { if (active) setStatus('error'); });
    return () => { active = false; };
  }, [bridge, refreshKey]);

  useEffect(() => {
    if (!bridge.listSavedReviews || watching) return;
    let active = true;
    void bridge.listSavedReviews().then((items) => {
      if (active) { setSaved(items); setSavedError(false); }
    }, () => { if (active) setSavedError(true); });
    return () => { active = false; };
  }, [bridge, refreshKey, watching]);

  const normalized = query.trim();
  useEffect(() => {
    if (normalized.length < 2 || !bridge.searchHistory) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void bridge.searchHistory?.(normalized).then(
        (result) => { if (active) setMatches({ query: normalized, rows: result.sessions }); },
        () => { if (active) setMatches({ query: normalized, rows: [], error: true }); },
      );
    }, 200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [bridge, normalized]);

  const groups = useMemo(() => {
    const result = new Map<string, HistorySession[]>();
    const sorted = [...sessions].sort((a, b) => (Date.parse(b.ended_at) || 0) - (Date.parse(a.ended_at) || 0));
    for (const session of sorted) {
      const key = `${session.tool}:${session.project_group_key}`;
      const group = result.get(key) ?? [];
      group.push(session);
      result.set(key, group);
    }
    return [...result];
  }, [sessions]);

  const liveThreads = useMemo(() => {
    const result = new Map<string, {
      prompts: { sequence: number; text: string | null }[];
      last: string;
      turnStatus: 'In progress' | 'Turn complete' | 'Turn interrupted' | null;
    }>();
    for (const prompt of live.prompts ?? []) {
      if (!prompt.thread) continue;
      const row = result.get(prompt.thread) ?? { prompts: [], last: '', turnStatus: null };
      row.prompts.push({ sequence: prompt.sequence, text: prompt.text });
      if (prompt.time) row.last = prompt.time;
      result.set(prompt.thread, row);
    }
    for (const { record } of live.items) {
      if (!record.codex_session_id) continue;
      const row = result.get(record.codex_session_id) ?? { prompts: [], last: '', turnStatus: null };
      if (!live.prompts && record.codex_activity === 'user_prompt') {
        row.prompts.push({ sequence: record.sequence, text: record.prompt_text ?? null });
      }
      if (record.codex_activity === 'turn_started') row.turnStatus = 'In progress';
      if (record.codex_activity === 'turn_completed') row.turnStatus = 'Turn complete';
      if (record.codex_activity === 'turn_interrupted') row.turnStatus = 'Turn interrupted';
      row.last = record.captured_at;
      result.set(record.codex_session_id, row);
    }
    return [...result].sort(([, a], [, b]) => (Date.parse(b.last) || 0) - (Date.parse(a.last) || 0));
  }, [live.items, live.prompts]);

  const fetchPrompts = useCallback((session: HistorySession, target: SessionTarget) => {
    const key = `${target.tool}:${target.id}`;
    setIndexes((value) => ({ ...value, [key]: { digest: session.source_file_sha256 } }));
    void bridge.listPrompts?.(target.id, target.tool).then((index) => {
      setIndexes((value) => ({ ...value, [key]: {
        digest: session.source_file_sha256,
        prompts: index.prompts.filter((item) => item.grouping === 'prompt_turn'),
      } }));
    }, () => setIndexes((value) => ({ ...value, [key]: {
      digest: session.source_file_sha256, error: 'Prompt history unavailable.',
    } })));
  }, [bridge]);

  const searchRows = matches?.query === normalized ? matches?.rows : undefined;
  const firstObservedThread = live.prompts?.[0]?.thread
    ?? live.items.find(({ record }) => record.codex_session_id)?.record.codex_session_id;
  const filtered = normalized.toLocaleLowerCase();
  const localMatches = normalized.length >= 2 ? sessions.filter((session) => {
    const target = targetFor(session);
    return `${target.title} ${target.project}`.toLocaleLowerCase().includes(filtered);
  }).slice(0, 30) : [];
  const resultIds = new Set((searchRows ?? []).map((row) => row.session_id));
  const openSearchSession = (session: HistorySession, target: SessionTarget) => {
    setQuery('');
    setExpanded((value) => ({ ...value, [`${session.tool}:${session.project_group_key}`]: true }));
    const index = indexes[`${target.tool}:${target.id}`];
    if (!index || index.error || index.digest !== session.source_file_sha256) fetchPrompts(session, target);
  };

  return (
    <aside className="desktop-library" aria-label="Projects and sessions">
      <div className="desktop-library-tools">
        <label className="desktop-search"><Search size={14} />
          <input type="search" aria-label="Search sessions and prompts" placeholder="Search sessions and prompts"
            value={query} maxLength={200} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <button type="button" className="desktop-icon" title="Refresh sessions" aria-label="Refresh sessions"
          onClick={() => setRefreshKey((value) => value + 1)}><RefreshCw size={15} /></button>
      </div>
      <nav className="desktop-session-tree" aria-label={normalized.length >= 2 ? 'Search results' : 'Session library'}>
        {normalized.length >= 2 ? (
          <>
            <h2>Search results</h2>
            {searchRows === undefined && bridge.searchHistory && <p role="status">Searching recorded prompts…</p>}
            {matches?.query === normalized && matches.error && <p role="status">Prompt search unavailable.</p>}
            {searchRows?.length === 0 && !localMatches.length && <p>No matches.</p>}
            {localMatches.filter((session) => !resultIds.has(session.session_id)).map((session) => {
              const target = targetFor(session);
              return <button className="desktop-session-row" type="button" key={target.id}
                onClick={() => { openSearchSession(session, target); onSession(target); }}>
                <Terminal size={14} /><span><strong>{target.title}</strong><small>{target.project}</small></span>
              </button>;
            })}
            {searchRows?.map((row) => {
              const target: SessionTarget = {
                id: row.session_id, source: row.source, tool: row.tool,
                project: row.project_display_name, title: promptTitle(row.title, 'Untitled session'),
              };
              return <div className="desktop-search-result" key={`${row.source}:${row.session_id}`}>
                <button type="button" className="desktop-session-row" onClick={() => {
                  const session = sessions.find((item) => item.session_id === row.session_id && item.tool === row.tool);
                  if (session && row.source === 'history') {
                    openSearchSession(session, target);
                    onSession(target);
                  } else onPrompt(target, row.prompts[0]?.start_sequence);
                }}>
                  <Terminal size={14} /><span><strong>{target.title}</strong><small>{target.project}</small></span>
                </button>
                {row.prompts.filter((prompt) => Boolean(prompt.first_line)).map((prompt) => (
                  <button type="button" className="desktop-prompt-row" key={`${prompt.prompt_id}:${prompt.start_sequence}`}
                    onClick={() => {
                      const session = sessions.find((item) => item.session_id === target.id && item.tool === target.tool);
                      if (session && row.source === 'history') openSearchSession(session, target);
                      onPrompt(target, prompt.start_sequence);
                    }}>
                    <MessageSquare size={12} /><span>{promptTitle(prompt.first_line)}</span>
                  </button>
                ))}
              </div>;
            })}
          </>
        ) : (
          <>
            {(live.recording || watching) && (
              <section>
                <h2>{watching ? 'Watching' : 'Last watched'}</h2>
                <button type="button" className="desktop-project-row" title="Review all project activity"
                  aria-current={liveOpen && liveTarget.projectActivity || undefined}
                  onClick={() => onLive({ thread: null, prompt: null, projectActivity: true })}>
                  <Folder size={14} /><strong>{liveProject}</strong>
                  {watching && <span className="desktop-live-dot" aria-label="Live" />}
                </button>
                {liveThreads.map(([id, thread], index) => {
                  const current = liveOpen && !liveTarget.projectActivity && (liveTarget.thread ?? firstObservedThread) === id;
                  return <div key={id}>
                    <button type="button" className="desktop-session-row" aria-current={current || undefined}
                      data-testid={`desktop-live-thread-${id}`}
                      onClick={() => onLive({ thread: id, prompt: null })}>
                      <Terminal size={14} /><span>
                        <strong>{promptTitle(thread.prompts[0]?.text, `Codex session ${index + 1}`)}</strong>
                        <small title={thread.turnStatus ?? undefined}>{countLabel(thread.prompts.length)}{live.earlier ? ' in view' : ''} · {displayTime(thread.last)}</small>
                      </span>
                      {watching && thread.turnStatus === 'In progress' &&
                        <i className="desktop-live-dot" aria-label="Turn in progress" />}
                    </button>
                    {current && thread.prompts.map((prompt) => (
                      <button type="button" className="desktop-prompt-row" key={prompt.sequence}
                        data-testid={`desktop-live-prompt-${prompt.sequence}`}
                        aria-current={(liveTarget.prompt ?? thread.prompts[thread.prompts.length - 1]?.sequence) === prompt.sequence || undefined}
                        onClick={() => onLive({ thread: id, prompt: prompt.sequence })}>
                        <MessageSquare size={12} /><span>{promptTitle(prompt.text)}</span>
                      </button>
                    ))}
                  </div>;
                })}
              </section>
            )}
            {(saved.length > 0 || savedError) && <section className="desktop-saved-reviews">
              <button type="button" className="desktop-project-row" aria-expanded={savedOpen}
                onClick={() => setSavedOpen((open) => !open)}>
                {savedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <Folder size={14} /><strong>Saved recordings</strong>
              </button>
              {savedError && <p>Saved recordings could not be loaded.</p>}
              {savedOpen && saved.map((recording) => {
                const current = savedView?.id === recording.id;
                return <div key={recording.id}>
                  <button type="button" className="desktop-session-row" aria-current={current || undefined}
                    onClick={() => onSaved?.(recording, { thread: null, prompt: null })}>
                    <Terminal size={14} /><span><strong>{recording.project}</strong>
                      <small>{displayTime(recording.createdAt)}</small></span>
                  </button>
                  {current && <div className="desktop-prompt-list">
                    <button type="button" className="desktop-prompt-row" aria-current={savedView.target.projectActivity || undefined}
                      onClick={() => onSaved?.(recording, { thread: null, prompt: null, projectActivity: true })}>
                      All project activity
                    </button>
                    {savedView.prompts?.map((prompt) =>
                      <button type="button" className="desktop-prompt-row" key={prompt.sequence}
                        aria-current={savedView.target.prompt === prompt.sequence || undefined}
                        onClick={() => onSaved?.(recording, { thread: prompt.thread, prompt: prompt.sequence })}>
                        <MessageSquare size={12} /><span>{promptTitle(prompt.text)}</span>
                      </button>)}
                  </div>}
                </div>;
              })}
            </section>}
            <h2>Projects</h2>
            {status === 'loading' && !groups.length && <p role="status">Loading sessions…</p>}
            {status === 'error' && <p role="alert">Session history could not be loaded.</p>}
            {status === 'ready' && !groups.length && <p>No recorded sessions yet.</p>}
            {groups.map(([key, group], groupIndex) => {
              const selectedGroup = group.some((session) => session.session_id === selected?.id && session.tool === selected.tool);
              const open = expanded[key] ?? (selectedGroup || groupIndex === 0);
              return <section key={key}>
                <button type="button" className="desktop-project-row" aria-expanded={open}
                  onClick={() => setExpanded((value) => ({ ...value, [key]: !open }))}>
                  {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <Folder size={14} /><strong>{group[0].project_display_name}</strong>
                  {watching && liveProject === group[0].project_display_name && (
                    <span className="desktop-live-dot" title="Watching live" aria-label="Watching live" />
                  )}
                  <small>{group.length}</small>
                </button>
                {open && group.map((session) => {
                  const target = targetFor(session);
                  const sessionKey = `${target.tool}:${target.id}`;
                  const sessionExpanded = selected?.source === 'history' && target.id === selected.id
                    && target.tool === selected.tool;
                  const current = sessionExpanded && !liveOpen;
                  const index = indexes[sessionKey];
                  return <div key={sessionKey}>
                    <button type="button" className="desktop-session-row" aria-current={current || undefined}
                      aria-expanded={sessionExpanded}
                      data-testid={`desktop-session-${session.session_id}`}
                      onClick={() => {
                        onSession(target);
                        if (!index || index.error || index.digest !== session.source_file_sha256) fetchPrompts(session, target);
                      }}>
                      <Terminal size={14} /><span>
                        <strong title={target.title}>{target.title}</strong>
                        <small data-testid="desktop-prompt-count">
                          {countLabel(session.parse_status === 'unsupported' ? null : session.prompt_count)} · {displayTime(session.ended_at)}
                          {session.parse_status === 'partial' && ' · Partial'}
                        </small>
                      </span>
                    </button>
                    {sessionExpanded && (
                      <div className="desktop-prompt-list">
                        {!index?.prompts && !index?.error && <p role="status">Loading prompts…</p>}
                        {index?.error && (
                          <div className="desktop-prompt-error">
                            <p role="alert">{index.error}</p>
                            <button type="button" className="desktop-prompt-row" onClick={() => fetchPrompts(session, target)}>
                              Retry loading prompts
                            </button>
                          </div>
                        )}
                        {index?.prompts?.length === 0 && !index.error && (
                          <p>{session.parse_status === 'unsupported'
                            ? 'Prompt history is unavailable for this recording format.'
                            : session.prompt_count === 0 ? 'No user prompts recorded.' : 'Prompt text unavailable.'}</p>
                        )}
                        {index?.prompts?.map((prompt) => (
                          <button type="button" className="desktop-prompt-row" key={`${prompt.prompt_id}:${prompt.start_sequence}`}
                            title={promptTitle(prompt.first_line)}
                            aria-current={!liveOpen && activePrompt === prompt.start_sequence || undefined}
                            data-testid={`desktop-prompt-${prompt.start_sequence}`}
                            onClick={() => onPrompt(target, prompt.start_sequence)}>
                            <MessageSquare size={12} /><span>{promptTitle(prompt.first_line)}</span>
                          </button>
                        ))}
                        {(index?.error || index?.prompts?.length === 0) && (
                          <button type="button" className="desktop-prompt-row" onClick={() => onPrompt(target)}>
                            Open recording
                          </button>
                        )}
                      </div>
                    )}
                  </div>;
                })}
              </section>;
            })}

          </>
        )}
      </nav>
    </aside>
  );
}
