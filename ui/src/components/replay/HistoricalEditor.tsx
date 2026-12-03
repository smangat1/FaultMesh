/// <reference types="vite/client" />
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Sparkles, X } from 'lucide-react';
import type { editor } from 'monaco-editor';
import type { CodeRange, CodeSelectionResponse, FileEvidence } from '../../replay/reviewEvidence';

export type EditorMode = 'inline' | 'split' | 'source';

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

type SplitRow = {
  kind: 'hunk' | 'context' | 'change';
  leftLine?: number;
  leftText: string;
  leftKind?: 'deleted' | 'empty';
  rightLine?: number;
  rightText: string;
  rightKind?: 'added' | 'empty';
};

function parseSplitPatch(patch: string): SplitRow[] {
  const rows: SplitRow[] = [];
  const lines = patch.split('\n');
  let leftNum = 0;
  let rightNum = 0;
  let removed: { line: number; text: string }[] = [];
  let added: { line: number; text: string }[] = [];

  function flushPending() {
    const count = Math.max(removed.length, added.length);
    for (let i = 0; i < count; i += 1) {
      const rem = removed[i];
      const add = added[i];
      rows.push({
        kind: 'change',
        leftLine: rem?.line,
        leftText: rem ? rem.text : '',
        leftKind: rem ? 'deleted' : 'empty',
        rightLine: add?.line,
        rightText: add ? add.text : '',
        rightKind: add ? 'added' : 'empty',
      });
    }
    removed = [];
    added = [];
  }

  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) {
      flushPending();
      leftNum = Number(hunk[1]);
      rightNum = Number(hunk[2]);
      rows.push({ kind: 'hunk', leftText: line, rightText: line });
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
    if (line.startsWith('-')) {
      removed.push({ line: leftNum++, text: line.slice(1) });
    } else if (line.startsWith('+')) {
      added.push({ line: rightNum++, text: line.slice(1) });
    } else if (line.startsWith(' ') || line === '') {
      flushPending();
      const text = line.startsWith(' ') ? line.slice(1) : '';
      rows.push({ kind: 'context', leftLine: leftNum++, leftText: text, rightLine: rightNum++, rightText: text });
    }
  }
  flushPending();
  return rows;
}

function splitDiffTokens(left: string, right: string) {
  let prefix = 0;
  const maxPrefix = Math.min(left.length, right.length);
  while (prefix < maxPrefix && left[prefix] === right[prefix]) prefix += 1;
  let suffix = 0;
  const maxSuffix = Math.min(left.length - prefix, right.length - prefix);
  while (suffix < maxSuffix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix += 1;
  return {
    leftBefore: left.slice(0, prefix),
    leftChanged: left.slice(prefix, left.length - suffix),
    leftAfter: left.slice(left.length - suffix),
    rightBefore: right.slice(0, prefix),
    rightChanged: right.slice(prefix, right.length - suffix),
    rightAfter: right.slice(right.length - suffix),
  };
}

function RecordedPatch({ patch, split = false }: { patch: string; split?: boolean }) {
  if (split) {
    const rows = parseSplitPatch(patch);
    return (
      <div className="review-split-patch" data-testid="review-split-patch">
        {rows.map((row, index) => {
          if (row.kind === 'hunk') {
            return <div key={index} className="review-split-hunk">{row.leftText}</div>;
          }
          const hasWordDiff = row.leftKind === 'deleted' && row.rightKind === 'added'
            && row.leftText.length > 0 && row.rightText.length > 0;
          const tokens = hasWordDiff ? splitDiffTokens(row.leftText, row.rightText) : null;
          return (
            <div key={index} className="review-split-row">
              <pre className={row.leftKind === 'deleted' ? 'review-deleted' : row.leftKind === 'empty' ? 'review-split-empty' : undefined}>
                <span className="review-split-gutter">
                  {row.leftLine ?? ''}{row.leftKind === 'deleted' ? ' −' : ''}
                </span>
                <span>{tokens ? <>{tokens.leftBefore}{tokens.leftChanged && <mark className="review-diff-del-word">{tokens.leftChanged}</mark>}{tokens.leftAfter}</> : row.leftText}</span>
              </pre>
              <pre className={row.rightKind === 'added' ? 'review-added' : row.rightKind === 'empty' ? 'review-split-empty' : undefined}>
                <span className="review-split-gutter">
                  {row.rightLine ?? ''}{row.rightKind === 'added' ? ' +' : ''}
                </span>
                <span>{tokens ? <>{tokens.rightBefore}{tokens.rightChanged && <mark className="review-diff-add-word">{tokens.rightChanged}</mark>}{tokens.rightAfter}</> : row.rightText}</span>
              </pre>
            </div>
          );
        })}
      </div>
    );
  }
  const lines = patch.split('\n');
  return (
    <pre className="review-patch" data-testid="review-patch">
      {lines.map((line, index) => {
        const hunk = /^@@ -\d+/.test(line);
        const added = line.startsWith('+') && !line.startsWith('+++ ');
        const deleted = line.startsWith('-') && !line.startsWith('--- ');
        return <span key={index} className={hunk ? 'review-patch-hunk' : added ? 'review-added' : deleted ? 'review-deleted' : undefined}>{line}{index < lines.length - 1 ? '\n' : null}</span>;
      })}
    </pre>
  );
}

export function HistoricalEditor({ path, evidence, sequence, versionLabel, mode: controlledMode, onModeChange, onExplain, explainSelection }: {
  path: string;
  evidence: FileEvidence;
  sequence: number;
  versionLabel?: string;
  mode?: EditorMode;
  onModeChange?: (mode: EditorMode) => void;
  onExplain?: () => void;
  explainSelection?: (range: CodeRange) => Promise<CodeSelectionResponse>;
}) {
  const [internalMode, setInternalMode] = useState<EditorMode>('inline');
  const mode = controlledMode ?? internalMode;
  const setMode = (next: EditorMode) => {
    setInternalMode(next);
    onModeChange?.(next);
  };
  const container = useRef<HTMLDivElement>(null);
  const docRef = useRef<HTMLElement>(null);
  const patchRef = useRef<HTMLDivElement>(null);
  const hunkIndex = useRef(-1);
  const diffEditor = useRef<editor.IStandaloneDiffEditor | null>(null);
  const modeRef = useRef<EditorMode>(mode);
  modeRef.current = mode;
  const [renderState, setRenderState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [hasChanges, setHasChanges] = useState(false);
  const [selection, setSelection] = useState<(Omit<CodeRange, 'sha256'> & { document: string }) | null>(null);
  const [patchSelection, setPatchSelection] = useState<{ text: string; linesLabel: string } | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const [selectionExplanation, setSelectionExplanation] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const request = useRef(0);
  const [explaining, setExplaining] = useState(false);
  const { before, after, source, sourceLabel, patch, changedAt, renamedFrom } = evidence;
  const revision = changedAt ?? sequence;
  const hasComparison = before !== null && after !== null;
  const isSourceMode = mode === 'source';
  const showMonaco = isSourceMode ? source !== null : hasComparison;
  const showPatch = !isSourceMode && !hasComparison && patch !== null;

  function computePopoverPos(anchorRect: { left: number; top: number; bottom: number }) {
    const docRect = docRef.current?.getBoundingClientRect();
    if (!docRect || docRect.width === 0 || docRect.height === 0) return null;
    const width = 340;
    const estHeight = 44;
    const left = Math.max(12, Math.min(anchorRect.left - docRect.left, docRect.width - width - 12));
    let top = anchorRect.bottom - docRect.top + 6;
    if (top + estHeight > docRect.height - 8) {
      top = Math.max(44, anchorRect.top - docRect.top - estHeight - 6);
    }
    return { top, left };
  }

  useEffect(() => {
    setRenderState('loading');
    setHasChanges(false);
    request.current += 1;
    setSelection(null);
    setPatchSelection(null);
    setPopoverPos(null);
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
        if (selection.isEmpty()) {
          setSelection(null);
          setPopoverPos(null);
          return;
        }
        const endLine = Math.max(selection.startLineNumber, selection.endLineNumber - (selection.endColumn === 1 ? 1 : 0));
        const pos = instance.getScrolledVisiblePosition({ lineNumber: endLine, column: selection.startColumn });
        const edRect = instance.getDomNode()?.getBoundingClientRect();
        if (pos && edRect) {
          setPopoverPos(computePopoverPos({
            left: edRect.left + pos.left,
            top: edRect.top + pos.top,
            bottom: edRect.top + pos.top + pos.height,
          }));
        }
        setSelection({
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
      if (isSourceMode && source !== null) {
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
          renderSideBySide: modeRef.current === 'split',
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
  }, [after, before, isSourceMode, path, revision, showMonaco, source, sourceLabel]);

  useEffect(() => {
    if (!isSourceMode && diffEditor.current) {
      diffEditor.current.updateOptions({ renderSideBySide: mode === 'split' });
    }
  }, [isSourceMode, mode]);

  function dismissSelection() {
    request.current += 1;
    setSelection(null);
    setPatchSelection(null);
    setPopoverPos(null);
    setSelectionExplanation(null);
    setExplaining(false);
    setCopied(false);
  }

  function copySelectedText() {
    let value = '';
    if (patchSelection) {
      value = patchSelection.text;
    } else if (selection) {
      const text = mode === 'source' ? source : selection.side === 'before' ? before : after;
      if (text !== null) {
        const lines = text.split('\n');
        const endLine = Math.max(selection.start_line, selection.end_line - (selection.end_column === 1 ? 1 : 0));
        value = lines.slice(selection.start_line - 1, endLine).join('\n');
      }
    }
    if (!value) return;
    void navigator.clipboard?.writeText(value).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }

  function handlePatchSelection() {
    const sel = window.getSelection();
    const selectedText = sel?.toString().trim() ?? '';
    if (!selectedText) {
      setPatchSelection(null);
      setPopoverPos(null);
      return;
    }
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const rect = range?.getBoundingClientRect?.();
    if (rect && rect.height > 0) {
      setPopoverPos(computePopoverPos({ left: rect.left, top: rect.top, bottom: rect.bottom }));
    } else {
      setPopoverPos(null);
    }
    const lineCount = selectedText.split('\n').length;
    const anchorEl = range?.startContainer instanceof Element
      ? range.startContainer : range?.startContainer?.parentElement;
    const kindEl = anchorEl?.closest?.('.review-deleted, .review-added');
    const isDeleted = Boolean(kindEl?.classList?.contains('review-deleted'));
    const isAdded = Boolean(kindEl?.classList?.contains('review-added'));
    const kindPrefix = isDeleted ? 'Removed' : isAdded ? 'Added' : 'Selected';
    setPatchSelection({
      text: selectedText,
      linesLabel: lineCount === 1 ? `${kindPrefix} patch line` : `${kindPrefix} ${lineCount} patch lines`,
    });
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
  const hunkCount = showPatch && patch ? patch.split('\n').filter((line) => /^@@ -\d+/.test(line)).length : 0;

  function jumpPatchHunk(direction: 'previous' | 'next') {
    const hunks = patchRef.current?.querySelectorAll('.review-split-hunk, .review-patch-hunk');
    if (!hunks?.length) return;
    const delta = direction === 'next' ? 1 : -1;
    const nextIndex = hunkIndex.current < 0
      ? (direction === 'next' ? 0 : hunks.length - 1)
      : (hunkIndex.current + delta + hunks.length) % hunks.length;
    hunkIndex.current = nextIndex;
    hunks[nextIndex]?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }

  return (
    <section ref={docRef} className="review-document" aria-label="Historical code">
      <div className="review-editor-toolbar">
        <span className="review-document-path" title={path}>{path}</span>
        <span className="review-document-version" data-sequence={changedAt ?? sequence} title="Recorded file version">
          {versionLabel ?? `#${changedAt ?? sequence}`}
        </span>
        {onExplain && (
          <button type="button" className="review-toolbar-explain" title="Explain change checkpoint"
            aria-label="Explain change checkpoint" onClick={onExplain}>
            <Sparkles size={12} /><span>Explain</span>
          </button>
        )}
        <div className="review-mode-buttons" role="group" aria-label="Editor view">
          {(['inline', 'split', 'source'] as const).map((item) => (
            <button type="button" key={item} onClick={() => setMode(item)} aria-pressed={mode === item}
              data-unavailable={item === 'source' && source === null ? 'true' : undefined}
              title={item === 'source' && source === null ? 'Full source is unavailable for this patch-only revision' : undefined}>
              {{ inline: 'Inline diff', split: 'Split diff', source: 'Source' }[item]}
            </button>
          ))}
        </div>
        {((showMonaco && mode !== 'source') || showPatch) && (
          <div className="review-mode-buttons" role="group" aria-label="Navigate changes">
            <button type="button" disabled={showMonaco ? !hasChanges : hunkCount === 0}
              onClick={() => showMonaco ? diffEditor.current?.goToDiff('previous') : jumpPatchHunk('previous')}
              aria-label="Previous change">↑</button>
            <button type="button" disabled={showMonaco ? !hasChanges : hunkCount === 0}
              onClick={() => showMonaco ? diffEditor.current?.goToDiff('next') : jumpPatchHunk('next')}
              aria-label="Next change">↓</button>
          </div>
        )}
      </div>
      {renamedFrom && <div className="review-editor-note">Renamed from {renamedFrom}</div>}
      {changedAt !== null && changedAt !== sequence && (
        <div className="review-editor-note">Last recorded change for this file at checkpoint {changedAt}</div>
      )}
      {(hasComparison || showPatch) && mode === 'split' && <div className="review-split-label"><span>Before</span><span>After</span></div>}
      {mode === 'source' && source !== null && <div className="review-editor-note">{sourceLabel} · Read only</div>}
      {showPatch && (
        <div ref={patchRef} className="review-fallback" onMouseUp={handlePatchSelection} onKeyUp={handlePatchSelection}>
          <p className="review-editor-note">Patch only. Full before-and-after source is unavailable.</p>
          <RecordedPatch patch={patch} split={mode === 'split'} />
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
          data-expanded={Boolean(selectionExplanation || explaining)}
          style={popoverPos ? { top: `${popoverPos.top}px`, left: `${popoverPos.left}px`, right: 'auto', bottom: 'auto' } : undefined}
          onKeyDown={(event) => { if (event.key === 'Escape') dismissSelection(); }}>
          <div className="review-popover-bar">
            <span className="review-popover-meta" title={`${selection.document} · checkpoint ${changedAt ?? sequence}`}>
              {selection.start_line === lastLine ? `Line ${selection.start_line}`
                : `Lines ${selection.start_line}–${lastLine}`}
            </span>
            {explainSelection && (
              <button type="button" className="review-popover-btn review-popover-btn-primary" disabled={explaining}
                onMouseDown={(event) => event.preventDefault()} onClick={() => void reviewSelection()}>
                <Sparkles size={13} />
                <span>{explaining ? 'Explaining…' : 'Explain selection'}</span>
              </button>
            )}
            <button type="button" className="review-popover-btn" onMouseDown={(event) => event.preventDefault()} onClick={copySelectedText}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <button type="button" className="review-popover-close" aria-label="Dismiss selection review" onClick={dismissSelection}>
              <X size={13} />
            </button>
          </div>
          {!explainSelection && <p className="review-popover-body">Local explanation unavailable for this recording.</p>}
          {selectionExplanation && <p className="review-popover-body" role="status">{selectionExplanation}</p>}
        </div>
      )}
      {showPatch && patchSelection && (
        <div className="review-selection-popover" role="region" aria-label="Review selection"
          style={popoverPos ? { top: `${popoverPos.top}px`, left: `${popoverPos.left}px`, right: 'auto', bottom: 'auto' } : undefined}
          onKeyDown={(event) => { if (event.key === 'Escape') dismissSelection(); }}>
          <div className="review-popover-bar">
            <span className="review-popover-meta" title={`Patch evidence · checkpoint ${changedAt ?? sequence}`}>
              {patchSelection.linesLabel}
            </span>
            {onExplain && (
              <button type="button" className="review-popover-btn review-popover-btn-primary"
                onMouseDown={(event) => event.preventDefault()} onClick={onExplain}>
                <Sparkles size={13} />
                <span>Explain change checkpoint</span>
              </button>
            )}
            <button type="button" className="review-popover-btn" onMouseDown={(event) => event.preventDefault()} onClick={copySelectedText}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <button type="button" className="review-popover-close" aria-label="Dismiss selection review" onClick={dismissSelection}>
              <X size={13} />
            </button>
          </div>
          {!onExplain && <p className="review-popover-body">Line-level explanation requires full recorded source.</p>}
        </div>
      )}
    </section>
  );
}
