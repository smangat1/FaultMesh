import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { File, Folder, PanelLeft, PanelRight, X } from 'lucide-react';
import type { ReplayAdapter, ReplayPromptGroup } from '../../adapter/replayAdapter';
import type { TimelineEntry } from '../../replay/types';
import { plainReplayStepLabel } from '../../replay/stepLabel';
import {
  changeAtCheckpoint, fileEvidence, indexReviewChanges, type CodeRange, type CodeSelectionResponse, type FileEvidence,
} from '../../replay/reviewEvidence';
import { HistoricalEditor, type EditorMode } from './HistoricalEditor';
import { promptTitle } from '../../replay/promptTitle';

type ReviewReader = Pick<ReplayAdapter, 'getRecordForSequence' | 'getTimelineEntry'
  | 'getTranscriptSpans' | 'getManifests' | 'getStoredContent'>;

interface FileTree {
  folders: Map<string, FileTree>;
  files: { name: string; path: string }[];
}
const newFolder = (): FileTree => ({ folders: new Map(), files: [] });

function buildTree(paths: string[]) {
  const root = newFolder();
  for (const path of paths.sort()) {
    const segments = path.split('/');
    const name = segments.pop() || path;
    let node = root;
    for (const segment of segments) {
      let folder = node.folders.get(segment);
      if (!folder) {
        folder = newFolder();
        node.folders.set(segment, folder);
      }
      node = folder;
    }
    node.files.push({ name, path });
  }
  return root;
}

interface ExplorerProps {
  tree: FileTree;
  activeFile: string | null;
  statusFor: (path: string) => string;
  onOpen: (path: string) => void;
}

function Explorer({ tree, activeFile, statusFor, onOpen }: ExplorerProps) {
  return (
    <ul className="review-file-tree">
      {[...tree.folders].map(([name, folder]) => (
        <li key={name}>
          <details open>
            <summary><Folder size={14} />{name}</summary>
            <Explorer tree={folder} activeFile={activeFile} statusFor={statusFor} onOpen={onOpen} />
          </details>
        </li>
      ))}
      {tree.files.map(({ name, path }) => {
        const status = statusFor(path);
        return (
          <li key={path}>
            <button type="button" className="review-file-row" aria-current={path === activeFile ? 'true' : undefined}
              aria-label={`${path} (${status})`} title={path} onClick={() => onOpen(path)}>
              <File size={14} />
              <span>{name}</span>
              <span className="review-file-status" data-status={status}>{status[0]?.toUpperCase()}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Activity({ adapter, entries, sequence, onSelect, limit, newestFirst, showHeading }: {
  adapter: ReviewReader;
  entries: TimelineEntry[];
  sequence: number;
  onSelect: (sequence: number) => void;
  limit?: number;
  newestFirst: boolean;
  showHeading: boolean;
}) {
  const activity = useMemo(() => {
    const spans = new Map<number, ReturnType<ReplayAdapter['getTranscriptSpans']>>();
    for (const span of adapter.getTranscriptSpans()) {
      if (span.kind === 'prompt') continue;
      const list = spans.get(span.sequence) ?? [];
      list.push(span);
      spans.set(span.sequence, list);
    }
    const shown = limit === undefined ? entries : entries.filter((entry, index) =>
      index >= entries.length - limit || entry.sequence === sequence);
    const calls = new Map<string, NonNullable<ReturnType<ReviewReader['getRecordForSequence']>>>();
    const results = new Set<string>();
    for (const entry of shown) {
      const record = adapter.getRecordForSequence(entry.sequence);
      if (!record?.tool_use_id) continue;
      if (record.codex_activity === 'tool_call') calls.set(record.tool_use_id, record);
      if (record.codex_activity === 'tool_result' && record.tool_name === 'ToolOutput') {
        results.add(record.tool_use_id);
      }
    }
    const ordered = newestFirst ? [...shown].reverse() : shown;
    return ordered.flatMap((entry) => {
      const record = adapter.getRecordForSequence(entry.sequence);
      if (record?.codex_activity === 'token_usage') return [];
      if (record?.codex_activity === 'tool_call' && record.tool_use_id
        && results.has(record.tool_use_id) && entry.sequence !== sequence) return [];
      const items: { label: string; text: string }[] = [];
      const add = (label: string, value: unknown) => {
        if (value === null || value === undefined || value === '') return;
        items.push({ label, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) });
      };
      const kind = record?.codex_activity;
      const call = record?.tool_name === 'ToolOutput' && record.tool_use_id
        ? calls.get(record.tool_use_id) : undefined;
      const input = record?.tool_input ?? call?.tool_input;
      const output = record?.tool_response;
      if (kind === 'user_prompt') add('User prompt', record?.prompt_text);
      const command = record?.edit_command || (input && typeof input === 'object'
        ? (input as Record<string, unknown>).command
        : null);
      if (command) add('Command', command);
      else add('Tool input', input);
      const stepSpans = spans.get(entry.sequence) || [];
      if (kind === 'plan' || kind === 'agent_message') {
        add(kind === 'plan' ? 'Agent-stated plan' : 'Public agent message', output);
      } else if (output && typeof output === 'object' && 'exit_code' in output) {
        add('Exit status', output.exit_code);
        if ('aggregated_output' in output) add('Command output', output.aggregated_output);
      } else if (!stepSpans.some((span) => span.kind === 'agent_message')) {
        add('Recorded output', output);
      }
      for (const span of stepSpans) {
        if (span.kind === 'command_output' && record?.tool_response != null) continue;
        add(span.kind === 'agent_message' ? 'Agent message' : 'Recorded output', span.text);
      }
      for (const result of entry.test_evidence) add('Recorded test result', result.counts || result.state);
      if (items.length === 0 && !kind && !record?.tool_name && !entry.gap_reason && !entry.changed_files.length) return [];
      const labels: Partial<Record<NonNullable<typeof kind>, string>> = {
        session_started: 'Codex session started', turn_started: 'Turn started',
        turn_completed: 'Turn completed', turn_interrupted: 'Turn interrupted',
        context_compacted: 'Context compacted', user_prompt: 'User prompt',
        agent_message: 'Agent message', plan: 'Agent plan', edit_patch: 'Codex-reported patch',
        error: 'Codex error', tool_call: 'Tool call', tool_result: 'Tool result',
      };
      const exitCode = output && typeof output === 'object' && 'exit_code' in output
        && typeof output.exit_code === 'number' ? output.exit_code : null;
      const failed = exitCode !== null && exitCode !== 0;
      const verification = typeof command === 'string'
        && /\b(pytest|vitest|unittest|(?:npm|pnpm|yarn|cargo|go|node)\s+(?:run\s+)?(?:test|--test))\b/i.test(command);
      const agentStatement = kind === 'plan' || kind === 'agent_message'
        || stepSpans.some((span) => span.kind === 'agent_message');
      const category = failed || kind === 'error' ? 'failure'
        : entry.changed_files.length ? 'change' : agentStatement ? 'statement'
          : verification || entry.test_evidence.length ? 'verification'
            : kind === 'tool_call' || kind === 'tool_result' || entry.tool_name ? 'routine' : 'lifecycle';
      return [{
        sequence: entry.sequence,
        label: entry.provenance === 'filesystem_observation' && entry.changed_files.length
          ? 'Observed file changes' : failed ? 'Command failed'
            : verification ? 'Test command' : call ? 'Tool call and result'
              : (kind && labels[kind]) || plainReplayStepLabel(record, entry),
        category, turn: record?.turn_id ?? null,
        excerpt: agentStatement ? promptTitle(typeof output === 'string' ? output
          : stepSpans.find((span) => span.kind === 'agent_message')?.text, '') : '',
        items,
        gap: entry.gap_reason,
        truncated: record?.truncated,
        paths: entry.changed_files.map(({ path }) => path),
      }];
    });
  }, [adapter, entries, limit, sequence, newestFirst]);
  const groups = useMemo(() => {
    const result: Array<typeof activity> = [];
    for (const step of activity) {
      const group = result[result.length - 1];
      const previous = group?.[group.length - 1];
      if (previous && step.turn === previous.turn
        && (step.category === 'routine' || step.category === 'verification')
        && step.category === previous.category) group.push(step);
      else result.push([step]);
    }
    return result;
  }, [activity]);

  return (
    <section aria-label="Recorded activity" className="review-activity">
      {showHeading && <h2>Recorded activity</h2>}
      {activity.length === 0 && <p>No agent activity was captured for this prompt.</p>}
      {groups.map((group) => (
        <details key={group[0].sequence} data-activity-kind={group[0].category}
          open={group.some((step) => step.sequence === sequence) || undefined}>
          <summary>{group.length > 1
            ? `${group.length} ${group[0].category === 'verification' ? 'test commands' : 'command and tool events'}`
            : group[0].label}
          {group.length === 1 && group[0].excerpt && <span className="review-activity-excerpt">{group[0].excerpt}</span>}
          </summary>
          {group.map((step) => <div key={step.sequence} className="review-activity-event">
          {group.length > 1 && <strong>{step.label} · #{step.sequence}</strong>}
          {step.gap && <p>{step.gap}</p>}
          {step.truncated && <p>Recorded content is truncated.</p>}
          {step.paths.length > 0 && <p>{step.paths.join(', ')}</p>}
          {step.items.map((item, index) => (
            <div key={index} className="review-activity-item"><strong>{item.label}</strong><pre>{item.text}</pre></div>
          ))}
          {(step.sequence !== sequence || step.paths.length > 0) && <button type="button"
            onClick={() => onSelect(step.sequence)}>{step.paths.length
              ? `Inspect changes · #${step.sequence}` : `Go to checkpoint ${step.sequence}`}</button>}
          </div>)}
        </details>
      ))}
    </section>
  );
}

export function CodeReview({ adapter, entries, prompt, sequence, onSelectSequence, onInteract,
  onExplain, explainSelection, children, loadFile, promptLabel = 'User prompt', activityLimit,
  compact = false }: {
  adapter: ReviewReader;
  entries: TimelineEntry[];
  prompt: ReplayPromptGroup | null;
  sequence: number;
  onSelectSequence: (sequence: number) => void;
  onInteract: () => void;
  onExplain?: (sequence: number) => void;
  explainSelection?: (range: CodeRange, requestId?: string) => Promise<CodeSelectionResponse>;
  children?: ReactNode;
  loadFile?: (sequence: number, path: string) => Promise<FileEvidence>;
  promptLabel?: string;
  activityLimit?: number;
  compact?: boolean;
}) {
  const files = useMemo(() => indexReviewChanges(entries), [entries]);
  const tree = useMemo(() => buildTree([...files.keys()]), [files]);
  const [preferredFile, setPreferredFile] = useState<string | null>(() => {
    return [...files].find(([, changes]) => changes.some((change) => change.sequence === sequence))?.[0]
      ?? files.keys().next().value ?? null;
  });
  const [openFiles, setOpenFiles] = useState<string[]>(() => preferredFile ? [preferredFile] : []);
  const [filesCollapsed, setFilesCollapsed] = useState(false);
  const [activityCollapsed, setActivityCollapsed] = useState(false);
  const [editorMode, setEditorMode] = useState<EditorMode>('inline');
  const visibleTabs = openFiles.filter((file) => files.has(file));
  const activeFile = preferredFile && visibleTabs.includes(preferredFile) ? preferredFile : visibleTabs[0] ?? null;
  const selectedChange = activeFile ? changeAtCheckpoint(files.get(activeFile) ?? [], sequence) : undefined;
  const [historical, setHistorical] = useState<{
    key: string; evidence?: FileEvidence; error?: boolean;
  } | null>(null);
  const evidenceSequence = selectedChange?.sequence ?? null;
  const requestKey = activeFile && evidenceSequence !== null ? `${evidenceSequence}:${activeFile}` : null;
  useEffect(() => {
    if (!loadFile || !activeFile || evidenceSequence === null || !requestKey) return;
    let cancelled = false;
    void loadFile(evidenceSequence, activeFile).then(
      (evidence) => { if (!cancelled) setHistorical({ key: requestKey, evidence }); },
      () => { if (!cancelled) setHistorical({ key: requestKey, error: true }); },
    );
    return () => { cancelled = true; };
  }, [loadFile, activeFile, evidenceSequence, requestKey]);
  const staticEvidence = useMemo(() => !loadFile && activeFile
    ? fileEvidence(adapter, activeFile, sequence, changeAtCheckpoint(files.get(activeFile) ?? [], sequence))
    : null, [loadFile, activeFile, adapter, files, sequence]);
  const currentEvidence = historical?.key === requestKey ? historical : null;
  const evidence = loadFile ? currentEvidence?.evidence : staticEvidence;
  const changeSequence = evidence?.changedAt ?? null;

  function open(path: string) {
    const changes = files.get(path) ?? [];
    const target = changeAtCheckpoint(changes, sequence) ?? changes[0];
    if ((loadFile || compact) && target) onSelectSequence(target.sequence);
    else onInteract();
    if (!openFiles.includes(path)) setOpenFiles([...openFiles, path]);
    setPreferredFile(path);
  }

  function close(path: string) {
    onInteract();
    setOpenFiles(openFiles.filter((file) => file !== path));
    if (activeFile === path) {
      const index = visibleTabs.indexOf(path);
      setPreferredFile(visibleTabs[index + 1] ?? visibleTabs[index - 1] ?? null);
    }
  }

  function statusFor(path: string) {
    const changes = files.get(path) || [];
    const change = changeAtCheckpoint(changes, sequence) ?? changes[0];
    return change?.file.renamed_from ? 'renamed' : change?.file.change || 'changed';
  }

  function selectCheckpoint(checkpoint: number) {
    if (loadFile || compact) {
      const paths = adapter.getTimelineEntry(checkpoint)?.changed_files ?? [];
      const path = paths.find((file) => file.renamed_from)?.path ?? paths[0]?.path;
      if (path) {
        setFilesCollapsed(false);
        setPreferredFile(path);
        setOpenFiles((files) => files.includes(path) ? files : [...files, path]);
      }
    }
    onSelectSequence(checkpoint);
  }

  const entry = adapter.getTimelineEntry(sequence);
  return (
    <div className="review-workbench" data-testid="code-review"
      data-files-collapsed={filesCollapsed} data-activity-collapsed={activityCollapsed}>
      <nav className="review-explorer" aria-label="Changed files">
        {compact ? <div className="review-pane-heading">
          {!filesCollapsed && <h2>Changes</h2>}
          <button type="button" className="desktop-icon" aria-label={filesCollapsed ? 'Show changes' : 'Collapse changes'}
            onClick={() => setFilesCollapsed((value) => !value)}><PanelLeft size={14} /></button>
        </div> : <h2>Changed files</h2>}
        {!filesCollapsed && (files.size > 0
          ? <Explorer tree={tree} activeFile={activeFile} statusFor={statusFor} onOpen={open} />
          : <p>No code to review</p>)}
      </nav>
      <div className="review-editor-area">
        {visibleTabs.length > 0 && (
          <div className="review-tab-bar" role="group" aria-label="Open files">
            {visibleTabs.map((path) => (
              <div key={path} className="review-tab" data-active={path === activeFile}>
                <button type="button" title={path} aria-label={`Open tab ${path}`}
                  aria-pressed={path === activeFile} onClick={() => open(path)}>{path.split('/').pop()}</button>
                <button type="button" aria-label={`Close tab ${path}`} onClick={() => close(path)}><X size={13} /></button>
              </div>
            ))}
          </div>
        )}
        {activeFile && evidence
          ? <HistoricalEditor path={activeFile} evidence={evidence} sequence={sequence}
              mode={editorMode} onModeChange={setEditorMode}
              onExplain={onExplain && changeSequence !== null ? () => onExplain(changeSequence) : undefined}
              explainSelection={explainSelection} />
          : <div className="review-empty">{currentEvidence?.error ? 'Historical file evidence is unavailable.'
            : loadFile && requestKey ? 'Loading historical evidence…'
              : loadFile && activeFile ? 'No version of this file was recorded at this checkpoint.'
                : files.size > 0 ? 'Choose a changed file to review.' : 'No recorded file changes yet.'}</div>}
      </div>
      <aside className="review-context" aria-label="Prompt and activity">
        {compact && <div className="review-pane-heading">
          {!activityCollapsed && <h2>Activity</h2>}
          <button type="button" className="desktop-icon" aria-label={activityCollapsed ? 'Show activity' : 'Collapse activity'}
            onClick={() => setActivityCollapsed((value) => !value)}><PanelRight size={14} /></button>
        </div>}
        {!activityCollapsed && <>
        <section className="review-prompt">
          {compact && prompt?.promptText ? <details>
            <summary>{promptTitle(prompt.promptText)}</summary>
            <pre data-testid="review-original-prompt">{prompt.promptText}</pre>
          </details> : <>
            <h2>{promptLabel}</h2>
            {prompt?.promptText ? <pre data-testid="review-original-prompt">{prompt.promptText}</pre> : <p>Original prompt text is unavailable.</p>}
          </>}
        </section>
        {entry && entry.completeness !== 'complete' && (
          <p className="review-record-status" role="status">Checkpoint evidence is {entry.completeness}.</p>
        )}
        <Activity adapter={adapter} entries={entries} sequence={sequence} onSelect={selectCheckpoint}
          limit={activityLimit} newestFirst={Boolean(loadFile)} showHeading={!compact} />
        {children}
        </>}
      </aside>
    </div>
  );
}
