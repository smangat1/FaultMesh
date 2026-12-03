/// <reference types="vite/client" />
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Sparkles, X } from 'lucide-react';
import type { editor } from 'monaco-editor';
import { LocalAiContext } from './localAi';
import type { CodeExplanationStage, CodeRange, CodeSelectionResponse, ContextQuestionResponse, FileEvidence } from '../../replay/reviewEvidence';

import {
  boundedExcerpt, diffCounterpart, patchSelectionContext, selectedLastLine, type ReviewActivityContext,
} from '../../replay/selectionContext';

type SelectionRange = Omit<CodeRange, 'sha256'>;

async function recordedRange(range: SelectionRange, document: string): Promise<CodeRange> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(document));
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const { path, sequence, side, start_line, start_column, end_line, end_column } = range;
  return { path, sequence, side, start_line, start_column, end_line, end_column, sha256 };
}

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
  leftPatchLine?: number;
  leftText: string;
  leftKind?: 'deleted' | 'empty';
  rightLine?: number;
  rightPatchLine?: number;
  rightText: string;
  rightKind?: 'added' | 'empty';
};

function parseSplitPatch(patch: string): SplitRow[] {
  const rows: SplitRow[] = [];
  const lines = patch.split(/\r\n|\n|\r/);
  let leftNum = 0;
  let rightNum = 0;
  let removed: { line: number; patchLine: number; text: string }[] = [];
  let added: { line: number; patchLine: number; text: string }[] = [];

  function flushPending() {
    const count = Math.max(removed.length, added.length);
    for (let i = 0; i < count; i += 1) {
      const rem = removed[i];
      const add = added[i];
      rows.push({
        kind: 'change',
        leftLine: rem?.line,
        leftPatchLine: rem?.patchLine,
        leftText: rem ? rem.text : '',
        leftKind: rem ? 'deleted' : 'empty',
        rightLine: add?.line,
        rightPatchLine: add?.patchLine,
        rightText: add ? add.text : '',
        rightKind: add ? 'added' : 'empty',
      });
    }
    removed = [];
    added = [];
  }

  for (const [index, line] of lines.entries()) {
    const patchLine = index + 1;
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
      removed.push({ line: leftNum++, patchLine, text: line.slice(1) });
    } else if (line.startsWith('+')) {
      added.push({ line: rightNum++, patchLine, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      flushPending();
      const text = line.slice(1);
      rows.push({ kind: 'context', leftLine: leftNum++, leftPatchLine: patchLine, leftText: text,
        rightLine: rightNum++, rightPatchLine: patchLine, rightText: text });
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

const RecordedPatch = memo(function RecordedPatch({ patch, split = false }: { patch: string; split?: boolean }) {
  const rows = split ? parseSplitPatch(patch) : [];
  if (rows.some((row) => row.kind !== 'hunk')) {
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
                <span data-patch-line={row.leftPatchLine}>{tokens ? <>{tokens.leftBefore}{tokens.leftChanged && <mark className="review-diff-del-word">{tokens.leftChanged}</mark>}{tokens.leftAfter}</> : row.leftText}</span>
              </pre>
              <pre className={row.rightKind === 'added' ? 'review-added' : row.rightKind === 'empty' ? 'review-split-empty' : undefined}>
                <span className="review-split-gutter">
                  {row.rightLine ?? ''}{row.rightKind === 'added' ? ' +' : ''}
                </span>
                <span data-patch-line={row.rightPatchLine}>{tokens ? <>{tokens.rightBefore}{tokens.rightChanged && <mark className="review-diff-add-word">{tokens.rightChanged}</mark>}{tokens.rightAfter}</> : row.rightText}</span>
              </pre>
            </div>
          );
        })}
      </div>
    );
  }
  const parts = patch.split(/(\r\n|\n|\r)/);
  return (
    <pre className="review-patch" data-testid="review-patch">
      {parts.filter((_, index) => index % 2 === 0).map((line, index) => {
        const hunk = line.startsWith('@@');
        const added = line.startsWith('+') && !line.startsWith('+++ ');
        const deleted = line.startsWith('-') && !line.startsWith('--- ');
        const style = hunk ? 'review-patch-hunk' : added ? 'review-added' : deleted ? 'review-deleted' : undefined;
        return <span key={index} className={style}>{line}{parts[index * 2 + 1]}</span>;
      })}
    </pre>
  );
});

function patchRange(selection: Range, path: string, sequence: number): Omit<CodeRange, 'sha256'> | null {
  function endpoint(node: Node, offset: number) {
    const element = node instanceof Element ? node : node.parentElement;
    const span = element?.closest<HTMLElement>('[data-patch-line]');
    const container = span ?? element?.closest<HTMLElement>('.review-patch');
    if (!container) return null;
    const prefix = document.createRange();
    prefix.selectNodeContents(container);
    prefix.setEnd(node, offset);
    const lines = prefix.toString().split(/\r\n|\n|\r/);
    return {
      container, split: Boolean(span),
      line: span ? Number(span.dataset.patchLine) : lines.length,
      column: lines[lines.length - 1].length + (span ? 2 : 1),
    };
  }

  const start = endpoint(selection.startContainer, selection.startOffset);
  const end = endpoint(selection.endContainer, selection.endOffset);
  // A native selection spanning split rows interleaves the two columns.
  if (!start || !end || start.container !== end.container) return null;
  if (start.split && start.column >= end.column) return null;
  return {
    path, sequence, side: 'patch', start_line: start.line, start_column: start.column,
    end_line: end.line, end_column: end.column,
  };
}

const explanationStages: Record<CodeExplanationStage, string> = {
  queued: 'Queued behind another local explanation',
  preparing: 'Preparing selected code',
  starting: 'Starting the local model',
  generating: 'Generating a local explanation',
  cancelling: 'Cancelling local explanation',
};

export function HistoricalEditor({ path, evidence, sequence, versionLabel, mode: controlledMode, onModeChange, onExplain, explainSelection, activityContext, prepareQuestion }: {
  path: string;
  evidence: FileEvidence;
  sequence: number;
  versionLabel?: string;
  mode?: EditorMode;
  onModeChange?: (mode: EditorMode) => void;
  onExplain?: () => void;
  explainSelection?: (range: CodeRange, requestId?: string) => Promise<CodeSelectionResponse>;
  activityContext?: ReviewActivityContext;
  prepareQuestion?: (range: CodeRange) => Promise<ContextQuestionResponse>;
}) {
  const ai = useContext(LocalAiContext);
  const bridge = ai?.bridge;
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
  const [selection, setSelection] = useState<(SelectionRange & {
    document: string; text: string; counterpart: ReturnType<typeof diffCounterpart>;
  }) | null>(null);
  const [patchSelection, setPatchSelection] = useState<{ text: string; linesLabel: string; range: Omit<CodeRange, 'sha256'> | null } | null>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number; bottom: number } | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const contextDetails = useRef<HTMLDetailsElement>(null);
  const [response, setResponse] = useState<CodeSelectionResponse | null>(null);
  const [copyMessage, setCopyMessage] = useState('');
  const [question, setQuestion] = useState<ContextQuestionResponse | 'loading' | null>(null);
  const questionRequest = useRef<symbol | null>(null);
  const pending = useRef<{ id: string; submitted: boolean } | null>(null);
  const [processing, setProcessing] = useState<CodeExplanationStage | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const { before, after, source, sourceLabel, patch, changedAt, renamedFrom } = evidence;
  const patchLines = useMemo(() => patch?.split(/\r\n|\n|\r/) ?? [], [patch]);
  const revision = changedAt ?? sequence;
  const hasComparison = before !== null && after !== null;
  const isSourceMode = mode === 'source';
  const showMonaco = isSourceMode ? source !== null : hasComparison;
  const showPatch = !isSourceMode && !hasComparison && patch !== null;

  function placeAnchor(rect: { left: number; top: number; bottom: number }) {
    const doc = docRef.current?.getBoundingClientRect();
    if (!doc) return;
    setAnchor({ left: rect.left - doc.left, top: rect.top - doc.top, bottom: rect.bottom - doc.top });
  }

  const abandonRequest = useCallback(() => {
    const request = pending.current;
    pending.current = null;
    questionRequest.current = null;
    if (request?.submitted) void bridge?.cancelCodeExplanation?.(request.id).catch(() => undefined);
  }, [bridge]);

  const resetFeedback = useCallback(() => {
    abandonRequest();
    setResponse(null);
    setProcessing(null);
    setCopyMessage('');
    setQuestion(null);
  }, [abandonRequest]);

  const dismissSelection = useCallback(() => {
    resetFeedback();
    setSelection(null);
    setPatchSelection(null);
    setAnchor(null);
  }, [resetFeedback]);

  useEffect(() => bridge?.onCodeExplanationProgress?.(({ requestId, stage }) => {
    if (pending.current?.id === requestId) setProcessing(stage);
  }), [bridge]);

  useEffect(() => {
    const doc = docRef.current;
    const finishDrag = () => { doc?.removeAttribute('data-selecting'); };
    window.addEventListener('pointerup', finishDrag, true);
    window.addEventListener('pointercancel', finishDrag, true);
    window.addEventListener('blur', finishDrag);
    return () => {
      window.removeEventListener('pointerup', finishDrag, true);
      window.removeEventListener('pointercancel', finishDrag, true);
      window.removeEventListener('blur', finishDrag);
    };
  }, []);

  const processingActive = processing !== null;
  useEffect(() => {
    if (!processingActive) return undefined;
    const start = performance.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [processingActive]);

  useLayoutEffect(() => {
    const popover = popoverRef.current;
    const doc = docRef.current;
    if (!popover || !doc || !anchor) return undefined;
    const position = () => {
      const left = Math.max(8, Math.min(anchor.left, doc.clientWidth - popover.offsetWidth - 8));
      const below = anchor.bottom + 6;
      const proposed = below + popover.offsetHeight <= doc.clientHeight - 8
        ? below : anchor.top - popover.offsetHeight - 6;
      const top = Math.max(8, Math.min(proposed, doc.clientHeight - popover.offsetHeight - 8));
      Object.assign(popover.style, { top: `${top}px`, left: `${left}px`, bottom: 'auto', right: 'auto' });
    };
    position();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(position);
    observer.observe(popover);
    observer.observe(doc);
    return () => observer.disconnect();
  }, [anchor, selection, patchSelection, processing, response, copyMessage, ai?.status]);

  useLayoutEffect(() => {
    dismissSelection();
    return abandonRequest;
  }, [abandonRequest, after, before, dismissSelection, mode, patch, path, revision, sequence, source]);

  useEffect(() => {
    setRenderState('loading');
    setHasChanges(false);
    if (!showMonaco || !container.current) return undefined;
    const host = container.current;
    let active = true;
    const disposables: { dispose(): void }[] = [];

    function watchSelection(
      instance: editor.ICodeEditor, document: string, side: 'before' | 'after', other?: editor.ITextModel,
    ) {
      disposables.unshift(instance.onDidChangeCursorSelection(({ selection }) => {
        if (!active) return;
        resetFeedback();
        if (selection.isEmpty()) {
          setSelection(null);
          setAnchor(null);
          return;
        }
        const pos = instance.getScrolledVisiblePosition(selection.getPosition());
        const edRect = instance.getDomNode()?.getBoundingClientRect();
        if (pos && edRect) {
          placeAnchor({
            left: edRect.left + pos.left,
            top: edRect.top + pos.top,
            bottom: edRect.top + pos.top + pos.height,
          });
        } else setAnchor(null);
        const range: SelectionRange = {
          start_line: selection.startLineNumber, start_column: selection.startColumn,
          end_line: selection.endLineNumber, end_column: selection.endColumn,
          path, sequence: revision, side,
        };
        setSelection({
          ...range, document, text: instance.getModel()?.getValueInRange(selection) ?? '',
          counterpart: other ? diffCounterpart(range, diffEditor.current?.getLineChanges() ?? null, other) : null,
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
        watchSelection(instance.getOriginalEditor(), 'Recorded before', 'before', modified);
        watchSelection(instance.getModifiedEditor(), 'Recorded after', 'after', original);
      }
      setRenderState('ready');
    }).catch((error: unknown) => {
      if (!active) return;
      console.error('Historical editor could not initialize', error);
      setRenderState('failed');
    });

    return () => {
      active = false;
      diffEditor.current = null;
      disposables.forEach((entry) => entry.dispose());
    };
  }, [after, before, dismissSelection, isSourceMode, path, resetFeedback, revision, showMonaco, source, sourceLabel]);

  useEffect(() => {
    if (!isSourceMode && diffEditor.current) {
      diffEditor.current.updateOptions({ renderSideBySide: mode === 'split' });
    }
  }, [isSourceMode, mode]);

  async function copySelectedText() {
    const text = patchSelection?.text ?? selection?.text;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopyMessage('Copied selected text.');
    } catch {
      setCopyMessage('Could not copy selected text. Try the system copy shortcut.');
    }
  }

  function handlePatchSelection() {
    const sel = window.getSelection();
    const selectedText = sel?.toString() ?? '';
    if (!sel || !selectedText.trim() || !patchRef.current?.contains(sel.anchorNode)
      || !patchRef.current.contains(sel.focusNode)) {
      dismissSelection();
      return;
    }
    resetFeedback();
    const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const rect = range?.getBoundingClientRect?.();
    if (rect && rect.height > 0) placeAnchor(rect);
    else setAnchor(null);
    const lineCount = selectedText.split(/\r\n|\n|\r/).length;
    const anchorEl = range?.startContainer instanceof Element
      ? range.startContainer : range?.startContainer?.parentElement;
    const kindEl = anchorEl?.closest?.('.review-deleted, .review-added');
    const isDeleted = Boolean(kindEl?.classList?.contains('review-deleted'));
    const isAdded = Boolean(kindEl?.classList?.contains('review-added'));
    const kindPrefix = isDeleted ? 'Removed' : isAdded ? 'Added' : 'Selected';
    setPatchSelection({
      text: selectedText,
      range: range ? patchRange(range, path, revision) : null,
      linesLabel: lineCount === 1 ? `${kindPrefix} patch line` : `${kindPrefix} ${lineCount} patch lines`,
    });
  }

  const range = patchSelection?.range ?? selection;
  const evidenceDocument = range?.side === 'patch' ? patch
    : mode === 'source' ? source : range?.side === 'before' ? before : after;

  async function previewQuestion() {
    if (!range || evidenceDocument === null || !prepareQuestion || question === 'loading') return;
    if (contextDetails.current) contextDetails.current.open = false;
    const request = Symbol();
    questionRequest.current = request;
    setQuestion('loading');
    try {
      const verified = await recordedRange(range, evidenceDocument);
      if (questionRequest.current !== request) return;
      const result = await prepareQuestion(verified);
      if (questionRequest.current === request) setQuestion(result);
    } catch {
      if (questionRequest.current === request) {
        setQuestion({ status: 'unavailable', message: 'The question could not be prepared. Try again.' });
      }
    }
  }

  async function copyQuestion() {
    if (!question || question === 'loading' || question.status !== 'ready') return;
    const request = questionRequest.current;
    try {
      await navigator.clipboard.writeText(question.question);
      if (questionRequest.current === request) setCopyMessage('Contextual question copied.');
    } catch {
      if (questionRequest.current === request) setCopyMessage('Could not copy the question. You can select and copy its text.');
    }
  }

  async function reviewSelection() {
    if (!explainSelection || pending.current) return;
    if (!range || evidenceDocument === null) return;
    const request = { id: crypto.randomUUID(), submitted: false };
    pending.current = request;
    setElapsed(0);
    setProcessing('preparing');
    setResponse(null);
    try {
      // Submit only the coordinates and digest. The backend reads the recording.
      const verified = await recordedRange(range, evidenceDocument);
      if (pending.current !== request) return;
      request.submitted = true;
      const explanation = await explainSelection(verified, request.id);
      if (pending.current === request) {
        setResponse(explanation);
        if ('status' in explanation && explanation.status === 'unavailable' && explanation.refresh_model_status) {
          void ai?.refresh();
        }
      }
    } catch {
      if (pending.current === request) {
        setResponse({ status: 'failed', message: 'FaultMesh could not request an explanation for this recording. Reopen it and try again.' });
      }
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setProcessing(null);
      }
    }
  }

  async function cancelExplanation() {
    const request = pending.current;
    if (!request) return;
    if (!request.submitted) {
      abandonRequest();
      setProcessing(null);
      setResponse({ status: 'cancelled', message: 'Local explanation cancelled.' });
      return;
    }
    try {
      await bridge?.cancelCodeExplanation?.(request.id);
    } catch {
      if (pending.current === request) setCopyMessage('Cancellation could not be sent. You can still dismiss the review.');
    }
  }

  const ready = !ai || ai.status === 'ready';
  const canExplain = Boolean(explainSelection && (selection || patchSelection?.range));
  const prerequisite = patchSelection && !patchSelection.range
    ? mode === 'split' ? 'Use Inline diff to explain a selection across split patch rows.'
      : 'Highlight text within the recorded patch.'
    : !explainSelection ? 'Local explanation is unavailable for this recording.'
    : !ready ? [ai?.message, ai?.status === 'model_missing' ? ai.filename : null].filter(Boolean).join(' ') : null;
  const resultText = response && ('superseded' in response ? 'A newer request replaced this explanation.'
    : response.status === 'explained' ? `Local model interpretation${patchSelection ? ' · Recorded patch' : ''} · ${response.cached ? 'Cached' : 'Completed'} · ${response.text}`
    : response.message);
  const lastLine = selection && selectedLastLine(selection);
  const patchContext = patchSelection?.range ? patchSelectionContext(patchLines, patchSelection.range) : null;
  const contextSummary = selection?.counterpart
    ? `${selection.counterpart.label} · ${boundedExcerpt(selection.counterpart.text.trim().split('\n')[0], 65)}`
    : activityContext?.objective && !patchContext ? `Prompt context · ${boundedExcerpt(activityContext.objective, 78)}`
      : 'Recorded context';
  const extraContext = Boolean(patchContext || selection?.counterpart || activityContext?.objective
    || activityContext?.publicStatement || activityContext?.test || activityContext?.revisions);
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
    <section ref={docRef} className="review-document" aria-label="Historical code"
      onPointerDownCapture={({ target, button, currentTarget }) => {
        if (button === 0 && target instanceof Node
          && (container.current?.contains(target) || patchRef.current?.contains(target))) {
          currentTarget.setAttribute('data-selecting', '');
        }
      }}>
      <div className="review-editor-toolbar">
        <span className="review-document-path" title={path}>{path}</span>
        <span className="review-document-version" data-sequence={changedAt ?? sequence} title="Recorded file version">
          {versionLabel ?? `#${changedAt ?? sequence}`}
        </span>
        {onExplain && (
          <button type="button" className="review-toolbar-explain" title="Explain change checkpoint"
            aria-label="Explain change checkpoint" onClick={onExplain}>
            <Sparkles size={12} /><span>Explain checkpoint</span>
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
          <p className="review-editor-note">Recorded patch. Full before-and-after source is unavailable.</p>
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
      {((showMonaco && selection) || (showPatch && patchSelection)) && (
        <div ref={popoverRef} className="review-selection-popover" role="region" aria-label="Review selection"
          data-expanded={true}
          onKeyDown={(event) => { if (event.key === 'Escape') dismissSelection(); }}>
          <div className="review-popover-bar">
            <span className="review-popover-meta" title={path}>
              {path.slice(path.lastIndexOf('/') + 1)} · {patchSelection?.linesLabel ?? (selection
                ? `${selection.document} · ${selection.start_line === lastLine ? `Line ${selection.start_line}`
                  : `Lines ${selection.start_line}–${lastLine}`}` : '')}
            </span>
            {canExplain && ready && !processing && (
              <button type="button" className="review-popover-btn review-popover-btn-primary"
                onMouseDown={(event) => event.preventDefault()} onClick={() => void reviewSelection()}>
                <Sparkles size={13} />
                <span>{response && !('status' in response && response.status === 'explained') ? 'Retry explanation' : patchSelection ? 'Explain patch selection' : 'Explain selection'}</span>
              </button>
            )}
            {canExplain && !ready && ai && ai.status !== 'checking' && (
              <button type="button" className="review-popover-btn review-popover-btn-primary"
                onMouseDown={(event) => event.preventDefault()} onClick={ai.openSetup}>Set up Local AI</button>
            )}
            {patchSelection && !explainSelection && onExplain && (
              <button type="button" className="review-popover-btn review-popover-btn-primary"
                onMouseDown={(event) => event.preventDefault()} onClick={onExplain}>Explain change checkpoint</button>
            )}
            {processing && bridge?.cancelCodeExplanation && <button type="button" className="review-popover-btn"
              disabled={processing === 'cancelling'} onMouseDown={(event) => event.preventDefault()}
              onClick={() => void cancelExplanation()}>Cancel</button>}
            <button type="button" className="review-popover-btn" onMouseDown={(event) => event.preventDefault()} onClick={() => void copySelectedText()}>
              {copyMessage === 'Copied selected text.' ? <Check size={13} /> : <Copy size={13} />}
              <span>Copy</span>
            </button>
            <button type="button" className="review-popover-close" aria-label="Dismiss selection review" onClick={dismissSelection}>
              <X size={13} />
            </button>
          </div>
          <p className="review-selection-origin">
            {patchSelection ? 'Recorded patch excerpt'
              : evidence.sourceVerified ? 'Verified historical source' : 'Recorded historical source'} · #{revision}
            {activityContext && ` · ${activityContext.label}`}
          </p>
          {patchContext?.mapping && <p className="review-selection-origin">{patchContext.kind} · {patchContext.mapping}</p>}
          {extraContext ? <details ref={contextDetails} className="review-selection-context">
            <summary>{contextSummary}</summary>
            {patchContext && <>
              <strong>{patchContext.header ?? 'Patch excerpt'}</strong>
              <pre>{patchContext.excerpt}</pre>
              {!patchContext.mapping && <p>Source line mapping is unavailable for this patch selection.</p>}
            </>}
            {selection?.counterpart && <pre>{selection.counterpart.text}</pre>}
            {activityContext?.revisions && <p>{activityContext.revisions}</p>}
            {activityContext?.objective && <>
              <strong>{activityContext.objectivePreview ? 'Prompt context preview' : 'Original prompt · context'}</strong>
              <p>{activityContext.objective}</p>
            </>}
            {activityContext?.publicStatement && <>
              <strong>Public agent statement · same turn</strong>
              <p>{activityContext.publicStatement}</p>
            </>}
            {activityContext?.test && <p>{activityContext.test}</p>}
          </details> : <p className="review-selection-origin">Additional recorded context is unavailable.</p>}
          {prepareQuestion && range && question !== 'loading' && question?.status !== 'ready' && (
            <button type="button" className="review-popover-btn review-question-action"
              onMouseDown={(event) => event.preventDefault()} onClick={() => void previewQuestion()}>
              Preview contextual question
            </button>
          )}
          {question === 'loading' && <p className="review-popover-body" role="status">Preparing recorded question…</p>}
          {question && question !== 'loading' && (question.status === 'ready' ? (
            <div className="review-selection-context">
              <pre className="review-question-preview" tabIndex={0} aria-label="Contextual question preview">{question.question}</pre>
              <button type="button" className="review-popover-btn review-question-action"
                onMouseDown={(event) => event.preventDefault()} onClick={() => void copyQuestion()}>Copy contextual question</button>
            </div>
          ) : <p className="review-popover-body" role="status">{question.message}</p>)}
          {prerequisite && <p className="review-popover-body" role="status">{prerequisite}</p>}
          {processing && <p className="review-popover-body" role="status">{explanationStages[processing]}… {elapsed}s elapsed</p>}
          {resultText && <p className="review-popover-body" role="status">{resultText}</p>}
          {copyMessage && <p className="review-popover-body" role="status">{copyMessage}</p>}
        </div>
      )}
    </section>
  );
}
