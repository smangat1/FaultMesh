/// <reference types="vite/client" />
import { useEffect, useRef, useState } from 'react';
import type { editor } from 'monaco-editor';
import type { CodeRange, CodeSelectionResponse, FileEvidence } from '../../replay/reviewEvidence';

type Mode = 'inline' | 'split' | 'source';

const options = {
  theme: 'vs-dark',
  automaticLayout: true,
  readOnly: true,
  domReadOnly: true,
  lineNumbers: 'on',
  minimap: { enabled: false },
  glyphMargin: false,
  folding: false,
  scrollBeyondLastLine: false,
  renderValidationDecorations: 'off',
  links: false,
  wordWrap: 'off',
  fontSize: 13,
  fontFamily: "'JetBrains Mono', Menlo, monospace",
} as const;

function RecordedPatch({ patch }: { patch: string }) {
  const lines = patch.split('\n');
  return (
    <pre className="review-patch" data-testid="review-patch">
      {lines.map((line, index) => {
        const added = line.startsWith('+') && !line.startsWith('+++ ');
        const deleted = line.startsWith('-') && !line.startsWith('--- ');
        return <span key={index} className={added ? 'review-added' : deleted ? 'review-deleted' : undefined}>{line}{index < lines.length - 1 ? '\n' : null}</span>;
      })}
    </pre>
  );
}

export function HistoricalEditor({ path, evidence, sequence, versionLabel, onExplain, explainSelection }: {
  path: string;
  evidence: FileEvidence;
  sequence: number;
  versionLabel?: string;
  onExplain?: () => void;
  explainSelection?: (range: CodeRange) => Promise<CodeSelectionResponse>;
}) {
  const [mode, setMode] = useState<Mode>('inline');
  const container = useRef<HTMLDivElement>(null);
  const diffEditor = useRef<editor.IStandaloneDiffEditor | null>(null);
  const [renderState, setRenderState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [hasChanges, setHasChanges] = useState(false);
  const [selection, setSelection] = useState<(Omit<CodeRange, 'sha256'> & { document: string }) | null>(null);
  const [selectionExplanation, setSelectionExplanation] = useState<string | null>(null);
  const request = useRef(0);
  const [explaining, setExplaining] = useState(false);
  const { before, after, source, sourceLabel, patch, changedAt, renamedFrom } = evidence;
  const revision = changedAt ?? sequence;
  const hasComparison = before !== null && after !== null;
  const showMonaco = mode === 'source' ? source !== null : hasComparison;
  const showPatch = mode !== 'source' && !hasComparison && patch !== null;

  useEffect(() => {
    setRenderState('loading');
    setHasChanges(false);
    request.current += 1;
    setSelection(null);
    setSelectionExplanation(null);
    setExplaining(false);
    if (!showMonaco || !container.current) return undefined;
    const host = container.current;
    let active = true;
    const disposables: { dispose(): void }[] = [];

    function watchSelection(instance: editor.ICodeEditor, document: string, side: CodeRange['side']) {
      disposables.unshift(instance.onDidChangeCursorSelection(({ selection }) => {
        if (!active) return;
        request.current += 1;
        setSelectionExplanation(null);
        setExplaining(false);
        setSelection(selection.isEmpty() ? null : {
          start_line: selection.startLineNumber, start_column: selection.startColumn,
          end_line: selection.endLineNumber, end_column: selection.endColumn,
          path, sequence: revision, side, document,
        });
      }));
      disposables.unshift(instance.onKeyDown((event) => {
        if (active && event.browserEvent.key === 'Escape') dismissSelection();
      }));
    }
    void Promise.all([
      import('./monacoReview'),
      document.fonts?.load('400 13px "JetBrains Mono"').catch(() => undefined),
    ]).then(([{ monaco }]) => {
      if (!active) return;
      const uri = (side: string) => monaco.Uri.from({ scheme: 'faultmesh-recording', path: `/${side}/${path}` });
      if (mode === 'source' && source !== null) {
        const model = monaco.editor.createModel(source, undefined, uri('source'));
        disposables.push(model);
        const instance = monaco.editor.create(host, { ...options, model, ariaLabel: sourceLabel });
        disposables.unshift(instance);
        watchSelection(instance, sourceLabel, sourceLabel === 'Recorded source before change' ? 'before' : 'after');
      } else if (before !== null && after !== null) {
        const original = monaco.editor.createModel(before, undefined, uri('before'));
        disposables.push(original);
        const modified = monaco.editor.createModel(after, undefined, uri('after'));
        disposables.push(modified);
        const instance = monaco.editor.createDiffEditor(host, {
          ...options,
          originalEditable: false,
          renderSideBySide: mode === 'split',
          useInlineViewWhenSpaceIsLimited: false,
          experimental: { useTrueInlineView: true },
          ignoreTrimWhitespace: false,
          renderMarginRevertIcon: false,
          renderGutterMenu: false,
          originalAriaLabel: 'Recorded before',
          modifiedAriaLabel: 'Recorded after',
        });
        diffEditor.current = instance;
        disposables.unshift(instance.onDidUpdateDiff(() => {
          if (active) setHasChanges(Boolean(instance.getLineChanges()?.length));
        }), instance);
        instance.setModel({ original, modified });
        watchSelection(instance.getOriginalEditor(), 'Recorded before', 'before');
        watchSelection(instance.getModifiedEditor(), 'Recorded after', 'after');
      }
      setRenderState('ready');
    }).catch((error: unknown) => {
      if (!active) return;
      console.error('Historical editor could not initialize', error);
      setRenderState('failed');
    });

    return () => {
      active = false;
      request.current += 1;
      diffEditor.current = null;
      disposables.forEach((entry) => entry.dispose());
    };
  }, [after, before, mode, path, revision, showMonaco, source, sourceLabel]);

  function dismissSelection() {
    request.current += 1;
    setSelection(null);
    setSelectionExplanation(null);
    setExplaining(false);
  }

  async function reviewSelection() {
    if (!selection || !explainSelection) return;
    const current = ++request.current;
    setExplaining(true);
    setSelectionExplanation(null);
    try {
      const { document: _label, ...range } = selection;
      const text = mode === 'source' ? source : range.side === 'before' ? before : after;
      if (text === null) {
        setSelectionExplanation('Full recorded source is unavailable for this side.');
        return;
      }
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      if (request.current !== current) return;
      const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const explanation = await explainSelection({ ...range, sha256 });
      if (request.current === current) {
        setSelectionExplanation('superseded' in explanation ? 'Another selection replaced this request.'
          : explanation.status === 'explained' ? `Local model interpretation · ${explanation.text}` : explanation.message);
      }
    } catch {
      if (request.current === current) setSelectionExplanation('Local explanation is unavailable.');
    } finally {
      if (request.current === current) setExplaining(false);
    }
  }

  const lastLine = selection && Math.max(selection.start_line, selection.end_line - (selection.end_column === 1 ? 1 : 0));

  return (
    <section className="review-document" aria-label="Historical code">
      <div className="review-editor-toolbar">
        <span className="review-document-path" title={path}>{path}</span>
        <span className="review-document-version" data-sequence={changedAt ?? sequence} title="Recorded file version">
          {versionLabel ?? `#${changedAt ?? sequence}`}
        </span>
        <div className="review-mode-buttons" role="group" aria-label="Editor view">
          {(['inline', 'split', 'source'] as const).map((item) => (
            <button type="button" key={item} onClick={() => setMode(item)} aria-pressed={mode === item}>
              {{ inline: 'Inline diff', split: 'Split diff', source: 'Source' }[item]}
            </button>
          ))}
        </div>
        {showMonaco && mode !== 'source' && (
          <div className="review-mode-buttons" role="group" aria-label="Navigate changes">
            <button type="button" disabled={!hasChanges} onClick={() => diffEditor.current?.goToDiff('previous')} aria-label="Previous change">↑</button>
            <button type="button" disabled={!hasChanges} onClick={() => diffEditor.current?.goToDiff('next')} aria-label="Next change">↓</button>
          </div>
        )}
      </div>
      {renamedFrom && <div className="review-editor-note">Renamed from {renamedFrom}</div>}
      {onExplain && <div className="review-editor-note">
        <button type="button" className="btn-ghost btn-sm" onClick={onExplain}>Explain change checkpoint</button>
      </div>}
      {changedAt !== null && changedAt !== sequence && (
        <div className="review-editor-note">Last recorded change for this file at checkpoint {changedAt}</div>
      )}
      {hasComparison && mode === 'split' && <div className="review-split-label"><span>Before</span><span>After</span></div>}
      {mode === 'source' && source !== null && <div className="review-editor-note">{sourceLabel} · Read only</div>}
      {showPatch && (
        <div className="review-fallback">
          <p className="review-editor-note">Patch only. Full before-and-after source is unavailable.</p>
          <RecordedPatch patch={patch} />
        </div>
      )}
      {!showMonaco && !showPatch && (
        <div className="review-empty">
          {mode === 'source'
            ? 'Historical source is unavailable at this checkpoint.'
            : source !== null ? 'A full comparison is unavailable. Source view has recorded content.' : 'No historical file content or patch is available at this checkpoint.'}
        </div>
      )}
      {showMonaco && (
        <>
          {renderState === 'loading' && <div className="review-editor-note" role="status">Loading editor…</div>}
          <div className="review-monaco" ref={container} data-editor-state={renderState} data-editor-mode={mode} />
          {renderState === 'failed' && (
            <div className="review-fallback">
              <p className="review-editor-note" role="alert">Editor unavailable. Showing recorded evidence as text.</p>
              {mode !== 'source' && patch
                ? <RecordedPatch patch={patch} />
                : mode !== 'source'
                  ? <div className="review-source-pair"><pre>{before}</pre><pre>{after}</pre></div>
                  : <pre>{source}</pre>}
            </div>
          )}
        </>
      )}
      {showMonaco && selection && (
        <div className="review-selection-popover" role="region" aria-label="Review selection"
          onKeyDown={(event) => { if (event.key === 'Escape') dismissSelection(); }}>
          <header>
            <strong>{selection.start_line === lastLine ? `Line ${selection.start_line}`
              : `Lines ${selection.start_line}–${lastLine}`}</strong>
            <button type="button" aria-label="Dismiss selection review" onClick={dismissSelection}>×</button>
          </header>
          <p>{selection.document} · checkpoint {changedAt ?? sequence}</p>
          {explainSelection ? <button type="button" disabled={explaining}
            onMouseDown={(event) => event.preventDefault()} onClick={() => void reviewSelection()}>
            {explaining ? 'Explaining selection…' : 'Explain selection'}
          </button> : <p>Local explanation unavailable for this recording.</p>}
          {selectionExplanation && <p role="status">{selectionExplanation}</p>}
        </div>
      )}
    </section>
  );
}
