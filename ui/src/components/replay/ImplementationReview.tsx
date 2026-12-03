import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, FileText, X } from 'lucide-react';
import type { ReplayAdapter, ReplayPromptGroup } from '../../adapter/replayAdapter';
import {
  activityTotals, changeKind, implementationActivity, lineChanges, type ActivityEvent, type ActivityGroup,
} from '../../replay/implementationActivity';
import { promptTitle } from '../../replay/promptTitle';
import { recordedActivityContext } from '../../replay/selectionContext';
import {
  fileEvidence, indexReviewChanges, type CodeRange, type CodeSelectionResponse, type ContextQuestionResponse, type FileEvidence,
} from '../../replay/reviewEvidence';
import type { TimelineEntry } from '../../replay/types';
import { HistoricalEditor, type EditorMode } from './HistoricalEditor';

export type ImplementationReader = Pick<ReplayAdapter, 'getRecordForSequence' | 'getTimelineEntry'
  | 'getTranscriptSpans' | 'getManifests' | 'getStoredContent'>;

type Props = {
  adapter: ImplementationReader;
  entries: TimelineEntry[];
  prompt: ReplayPromptGroup | null;
  status: string;
  elapsed?: string;
  partial?: boolean;
  projectObservations?: boolean;
  promptPreview?: boolean;
  includePrompts?: boolean;
  requestedEvent?: { sequence: number };
  onInspect?: () => void;
  onOverview?: () => void;
  loadFile?: (sequence: number, path: string) => Promise<FileEvidence>;
  explainSelection?: (range: CodeRange, requestId?: string) => Promise<CodeSelectionResponse>;
  prepareQuestion?: (range: CodeRange) => Promise<ContextQuestionResponse>;
  onExplain?: (sequence: number) => void;
  checkpointExplanation?: { sequence: number; text?: string; loading: boolean };
  pagination?: ReactNode;
  controls?: ReactNode;
};

const GROUP_PAGE = 50;
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });

function eventTime(event: ActivityEvent) {
  const raw = event.record?.source_timestamp || event.record?.observed_at
    || (event.record?.timestamp_inferred ? null : event.entry.captured_at);
  return raw && Number.isFinite(Date.parse(raw)) ? clock.format(new Date(raw)) : 'Time unavailable';
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
}

function Evidence({ event, compact = false }: { event: ActivityEvent; compact?: boolean }) {
  const { entry, record, call, command, spans } = event;
  const output = record?.tool_response;
  const response = output && typeof output === 'object' && 'aggregated_output' in output
    ? output.aggregated_output : output;
  const input = record?.tool_input ?? call?.tool_input;
  const data: { name: string; value: unknown }[] = [
    { name: 'Command', value: command },
    { name: 'Original request', value: record?.prompt_text },
    { name: 'Tool input', value: command ? null : input },
    { name: command ? 'Recorded output' : 'Recorded evidence', value: response },
    { name: 'Exit code', value: event.exit },
    { name: 'Recorded patch', value: record?.edit_patch },
    { name: 'Agent decision', value: record?.decision },
    ...spans.filter((span) => span.text !== response).map((span) => ({
      name: span.kind === 'agent_message' ? 'Public agent message' : 'Recorded output', value: span.text,
    })),
    ...entry.test_evidence.map((result) => ({
      name: 'Recorded test result', value: { state: result.state, counts: result.counts, scope: result.suite_scope },
    })),
  ];
  const entries = data.filter(({ value }) => value !== null && value !== undefined && value !== '');
  return <div className="implementation-evidence">
    <p>{event.description} {event.result && <strong>{event.result}.</strong>}</p>
    {entry.gap_reason && <p>Some evidence is unavailable for this activity.</p>}
    {record?.truncated && <p>Recorded text was truncated.</p>}
    {compact && entries.length > 0 ? (
      <details className="implementation-raw-evidence">
        <summary>Raw tool output &amp; patch</summary>
        {entries.map(({ name, value }, index) => (
          <div key={index}><h3>{name}</h3><pre>{text(value)}</pre></div>
        ))}
      </details>
    ) : entries.map(({ name, value }, index) => (
      <div key={index}><h3>{name}</h3><pre>{text(value)}</pre></div>
    ))}
    <details>
      <summary>Recording details</summary>
      <p>{(entry.provenance || 'unknown provenance').replace(/_/g, ' ')} · {eventTime(event)} · Record {entry.sequence}</p>
      {entry.tool_name && <p>Tool: {entry.tool_name}</p>}
      {entry.gap_reason && <p>{entry.gap_reason}</p>}
      {call && <p>Matched tool call at record {call.sequence}.</p>}
    </details>
  </div>;
}

function GroupRow({ group, onSelect }: { group: ActivityGroup; onSelect: () => void }) {
  const first = group.events[0];
  const last = group.events[group.events.length - 1];
  const files = [...new Set(group.events.flatMap((event) => event.files.map((file) => file.path)))];
  const time = first === last ? eventTime(first) : `${eventTime(first)} – ${eventTime(last)}`;
  return <li data-activity-kind={first.kind}>
    <button type="button" className="implementation-event" onClick={onSelect} data-testid={`implementation-event-${first.entry.sequence}`}>
      <span><strong>{group.title}</strong><small>{group.description}</small>
        {files.length > 0 && <small title={files.join(', ')}>{files.slice(0, 3).join(', ')}{files.length > 3 && ` and ${files.length - 3} more`}</small>}
      </span>
      <span className="implementation-event-meta"><time>{time}</time>{first === last && first.result && <small>{first.result}</small>}</span>
    </button>
  </li>;
}

export function ImplementationReview({
  adapter, entries, prompt, status, elapsed, partial, projectObservations, promptPreview, includePrompts, requestedEvent, onInspect, onOverview,
  loadFile, explainSelection, prepareQuestion, onExplain, checkpointExplanation, pagination, controls,
}: Props) {
  const groups = useMemo(() =>
    implementationActivity(entries, (sequence) => adapter.getRecordForSequence(sequence), adapter.getTranscriptSpans(), includePrompts),
  [adapter, entries, includePrompts]);
  const codeGroups = useMemo(() =>
    groups.filter((group) => group.events.some((event) => event.kind === 'change' || event.files.length > 0)),
  [groups]);
  const totals = useMemo(() => activityTotals(groups), [groups]);
  const [showNonCode, setShowNonCode] = useState(false);
  const visibleGroups = showNonCode ? groups : codeGroups;
  const [selected, setSelected] = useState<number | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const [openFiles, setOpenFiles] = useState<string[]>([]);
  const [groupPage, setGroupPage] = useState<number | null>(null);
  const [expandedEvent, setExpandedEvent] = useState<number | null>(null);
  const [editorMode, setEditorMode] = useState<EditorMode>('inline');
  useEffect(() => {
    if (!requestedEvent) return;
    setSelected(requestedEvent.sequence);
    setExpandedEvent(requestedEvent.sequence);
    setFile(null);
    setOpenFiles([]);
  }, [requestedEvent]);
  const selection = selected === null ? undefined : groups.find((group) =>
    group.events.some((event) => event.entry.sequence === selected));
  const active = selection?.events.find((event) => event.entry.sequence === selected);
  const changed = file ? active?.files.find(({ path }) => file === path) : undefined;
  const versions = useMemo(() => indexReviewChanges(entries), [entries]);
  const sequence = active?.entry.sequence;
  const key = file && changed && sequence !== undefined ? `${sequence}:${file}` : null;
  const [loaded, setLoaded] = useState<{ key: string; evidence?: FileEvidence } | null>(null);
  useEffect(() => {
    if (!key || !file || sequence === undefined || !loadFile) return;
    let current = true;
    void loadFile(sequence, file).then(
      (evidence) => { if (current) setLoaded({ key, evidence }); },
      () => { if (current) setLoaded({ key }); },
    );
    return () => { current = false; };
  }, [key, file, sequence, loadFile]);
  const historical = useMemo(() => !loadFile && changed && file && sequence !== undefined
    ? fileEvidence(adapter, file, sequence, versions.get(file)?.find((version) => version.sequence === sequence))
    : null, [loadFile, adapter, changed, file, sequence, versions]);
  const evidence = loadFile ? (loaded?.key === key ? loaded?.evidence : null) : historical;

  function inspect(group: ActivityGroup) {
    onInspect?.();
    setSelected(group.events[0].entry.sequence);
    setExpandedEvent(group.events.length === 1 ? group.events[0].entry.sequence : null);
    setFile(null);
    setOpenFiles([]);
  }

  function viewFile(path: string) {
    setFile(path);
    setOpenFiles((files) => files.includes(path) ? files : [...files, path]);
  }

  function overview() {
    setSelected(null);
    setFile(null);
    setOpenFiles([]);
    onOverview?.();
  }

  if (selection && active) {
    const matchingRevisions = file ? versions.get(file) ?? [] : [];
    const navGroups = visibleGroups.includes(selection) ? visibleGroups : groups;
    const groupIndex = navGroups.indexOf(selection);
    const prevGroup = groupIndex > 0 ? navGroups[groupIndex - 1] : undefined;
    const nextGroup = groupIndex >= 0 && groupIndex < navGroups.length - 1 ? navGroups[groupIndex + 1] : undefined;
    return <section className="implementation-review implementation-detail" aria-label="Implementation event">
      <header className="implementation-bar">
        <button type="button" className="desktop-action" onClick={overview}>Overview</button>
        <strong>{active.title}</strong>
        <time>{eventTime(active)}</time>
        <span className="implementation-bar-spacer" />
        {navGroups.length > 1 && (
          <div className="implementation-event-nav" role="group" aria-label="Navigate events">
            <button type="button" className="desktop-action" disabled={!prevGroup}
              onClick={() => prevGroup && inspect(prevGroup)} aria-label="Previous event">
              <ChevronLeft size={14} /><span>Prev</span>
            </button>
            <span className="implementation-event-pos">{groupIndex + 1} / {navGroups.length}</span>
            <button type="button" className="desktop-action" disabled={!nextGroup}
              onClick={() => nextGroup && inspect(nextGroup)} aria-label="Next event">
              <span>Next</span><ChevronRight size={14} />
            </button>
          </div>
        )}
      </header>
      <div className={active.files.length ? 'implementation-inspect-code' : 'implementation-inspect-evidence'}>
        <section className="implementation-event-evidence">
          {active.files.length > 0 && <>
            <h2>Changed files</h2>
            <div className="implementation-file-list">{active.files.map((item) => {
              const kind = changeKind(item);
              const lines = lineChanges(item) ?? (() => {
                if (!item.unified_diff) return null;
                let added = 0;
                let removed = 0;
                let hunks = false;
                for (const line of item.unified_diff.split('\n')) {
                  if (/^@@ -\d/.test(line)) hunks = true;
                  else if (hunks && line.startsWith('+')) added += 1;
                  else if (hunks && line.startsWith('-')) removed += 1;
                }
                return hunks ? { added, removed } : null;
              })();
              const isOpen = file === item.path;
              return <div className="implementation-file-row" key={item.path} data-open={isOpen}>
                <button type="button" className="implementation-file-btn"
                  aria-pressed={file === item.path}
                  onClick={() => viewFile(item.path)}>
                  <FileText size={13} className="implementation-file-icon" />
                  <span className="implementation-file-info">
                    <strong>{item.path}</strong>
                    <small>
                      <span className="implementation-file-badge" data-kind={kind}>{kind[0]?.toUpperCase()}</span>
                      {kind}{lines ? ` · +${lines.added} −${lines.removed}` : ''}
                    </small>
                  </span>
                </button>
              </div>;
            })}</div>
            {matchingRevisions.length > 1 && <label className="implementation-versions">Recorded versions
              <select value={sequence} onChange={(event) => setSelected(Number(event.target.value))}>
                {matchingRevisions.map((version, index) => <option value={version.sequence} key={version.sequence}>
                  {index === matchingRevisions.length - 1 ? 'Latest shown' : `Earlier change ${index + 1}`}
                </option>)}
              </select>
            </label>}
          </>}
          {selection.events.length > 1 ? <>
            <p>{selection.description}</p>
            {selection.events.map((event) => <div className="implementation-sub-event" key={event.entry.sequence}>
              <button type="button" aria-expanded={expandedEvent === event.entry.sequence}
                onClick={() => {
                  if (event.files.length) setSelected(event.entry.sequence);
                  setExpandedEvent((value) => value === event.entry.sequence ? null : event.entry.sequence);
                }}>
                {event.title} · {eventTime(event)}
              </button>
              {expandedEvent === event.entry.sequence && <Evidence event={event} compact={active.files.length > 0} />}
            </div>)}
          </> : <Evidence event={active} compact={active.files.length > 0} />}
          {active.kind === 'completion' && <p>The agent’s final message is its own report. Recorded checks appear in the overview.</p>}
          {checkpointExplanation && checkpointExplanation.sequence === active.entry.sequence
            && (checkpointExplanation.loading || checkpointExplanation.text) &&
            <section className="implementation-local-explanation" aria-label="Local explanation">
              <h2>Local explanation</h2>
              <p role="status">{checkpointExplanation.loading ? 'Reading the recorded change…' : checkpointExplanation.text}</p>
            </section>}
        </section>
        {active.files.length > 0 && (() => {
          const primaryTabs = openFiles.filter((path) => active.files.some((item) => item.path === path));
          return (
            <div className="review-editor-area">
              {primaryTabs.length > 0 && (
                <div className="review-tab-bar" role="group" aria-label="Open files">
                  {primaryTabs.map((path) => (
                    <div className="review-tab" data-active={path === file} key={path}>
                      <button type="button" className="review-tab-btn" title={path} aria-pressed={path === file}
                        onClick={() => viewFile(path)}>
                        <FileText size={12} />
                        <span>{path.split('/').pop()}</span>
                      </button>
                      <button type="button" className="review-tab-close" aria-label={`Close tab ${path}`} onClick={() => {
                        const next = primaryTabs.filter((value) => value !== path);
                        setOpenFiles(next);
                        if (path === file) setFile(next[0] ?? null);
                      }}><X size={12} /></button>
                    </div>
                  ))}
                </div>
              )}
              {file && evidence && sequence !== undefined
                ? <HistoricalEditor key={key} path={file} evidence={evidence} sequence={sequence}
                    mode={editorMode} onModeChange={setEditorMode}
                    versionLabel={`Recorded at ${eventTime(active)}`}
                    onExplain={onExplain ? () => onExplain(sequence) : undefined}
                    explainSelection={explainSelection} prepareQuestion={prepareQuestion}
                    activityContext={recordedActivityContext(active, {
                      text: prompt?.promptText ?? null,
                      record: prompt ? adapter.getRecordForSequence(prompt.startSequence) : null,
                      preview: promptPreview,
                    }, groups, matchingRevisions)} />
                : <div className="review-empty">{key ? loaded?.key === key ? 'Recorded source is unavailable.' : 'Loading recorded source…'
                  : 'Select a changed file to inspect the recorded code.'}</div>}
            </div>
          );
        })()}
      </div>
    </section>;
  }

  const pageCount = Math.max(1, Math.ceil(visibleGroups.length / GROUP_PAGE));
  const page = Math.min(groupPage ?? pageCount - 1, pageCount - 1);
  const shown = visibleGroups.slice(page * GROUP_PAGE, (page + 1) * GROUP_PAGE);
  let endpoint: ActivityGroup | undefined;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    if (groups[index].events.some((event) => ['plan', 'message', 'completion'].includes(event.kind))) {
      endpoint = groups[index];
      break;
    }
  }
  const latest = visibleGroups[visibleGroups.length - 1] ?? groups[groups.length - 1];
  const requestText = promptTitle(prompt?.promptText);
  const sentenceEnd = requestText.search(/[.!?]\s/);
  const title = sentenceEnd >= 10 ? requestText.slice(0, sentenceEnd + 1) : requestText;
  const preview = requestText.slice(title.length).trim();
  return <section className="implementation-review" aria-label="Prompt overview" data-testid="implementation-overview">
    <div className="implementation-scroller">
      <div className="implementation-content">
        <header className="implementation-heading">
          <h1>{prompt ? title : 'Recorded project activity'}</h1>
          <p><strong>{status}</strong>{elapsed && ` · ${elapsed}`}</p>
          {preview && <p>{preview}</p>}
          {prompt?.promptText ? <details className="implementation-prompt">
            <summary>{promptPreview ? 'Original request preview' : 'Read the original request'}</summary>
            <pre data-testid="review-original-prompt">{prompt.promptText}</pre>
            {promptPreview && <p>The full original request is not loaded yet.</p>}
          </details> : !includePrompts && <p>Original request text is unavailable.</p>}
        </header>
        <section className="implementation-summary" aria-label="Recorded outcomes">
          <div className="implementation-stats">
            <div><strong>{totals.paths}</strong><span>changed files{partial ? ' shown' : ''}</span></div>
            <div><strong>{groups.length}</strong><span>activity groups{partial ? ' shown' : ''}</span></div>
            <div><strong>{totals.failures}</strong><span>recorded failures</span></div>
            <div><strong>{totals.tests}</strong><span>test activities recorded</span></div>
          </div>
          {totals.categories.size > 0 && <p>{['created', 'modified', 'deleted', 'renamed']
            .map((kind) => `${totals.categories.get(kind)?.size ?? 0} ${kind}`).join(' · ')}
            {totals.overlaps && ' · A file may appear in more than one category.'}</p>}
          {totals.fileEvents > 0 && <p>{totals.countable ? `+${totals.added} −${totals.removed} lines across recorded edits`
            : 'Added and removed line counts are unavailable.'}
            {totals.countable > 0 && (totals.countable < totals.fileEvents
              ? ' · Counts cover available comparisons only, including repeated edits.' : ' · Includes repeated edits.')}</p>}
          {totals.tests > 0 && <p>{totals.passedTests} reported passing · {totals.failedTests} failed
            {totals.successfulTestCommands > 0 && ` · ${totals.successfulTestCommands} test commands exited successfully`}</p>}
          {totals.commandFailures > 0 && totals.commandFailures !== totals.failures &&
            <p>{totals.commandFailures} of the recorded failures came from commands.</p>}
          {projectObservations && <p>File changes are observed across the project during this time range.</p>}
          {partial && <p>Totals cover the activity shown. Earlier recording may contain more evidence.</p>}
          {endpoint && <p className="implementation-latest-note">
            <strong>{endpoint.title}</strong> {endpoint.description}
          </p>}
          {latest && latest !== endpoint && latest.events[0].kind !== 'lifecycle' && <p className="implementation-latest-note">
            Latest activity <button type="button" className="desktop-action" onClick={() => inspect(latest)}>{latest.title}</button>
          </p>}
        </section>
        <section aria-label="Implementation activity" className="implementation-story">
          <div className="implementation-story-header">
            <h2>{showNonCode ? 'All implementation activity' : 'Code changes'}</h2>
            <div className="implementation-filter-pills" role="group" aria-label="Filter activity">
              <button type="button" aria-pressed={!showNonCode} onClick={() => { setShowNonCode(false); setGroupPage(null); }}>
                Code changes ({codeGroups.length})
              </button>
              <button type="button" aria-pressed={showNonCode} onClick={() => { setShowNonCode(true); setGroupPage(null); }}>
                All activity ({groups.length})
              </button>
            </div>
          </div>
          {pagination}
          {pageCount > 1 && <div className="implementation-pages">
            <button type="button" className="desktop-action" disabled={!page} onClick={() => setGroupPage(page - 1)}>Earlier groups</button>
            <span>{page + 1} of {pageCount}</span>
            <button type="button" className="desktop-action" disabled={page + 1 >= pageCount} onClick={() => setGroupPage(page + 1)}>Later groups</button>
          </div>}
          {visibleGroups.length === 0 && (
            <p className="implementation-empty-filter">
              {groups.length > 0
                ? <>No code changes in this prompt. <button type="button" className="desktop-action" onClick={() => setShowNonCode(true)}>Show {groups.length} non-code events</button></>
                : 'There is no implementation activity in this view.'}
            </p>
          )}
          <ol>{shown.map((group) => <GroupRow key={group.events[0].entry.sequence} group={group} onSelect={() => inspect(group)} />)}</ol>
        </section>
        {controls}
      </div>
    </div>
  </section>;
}
