import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ReplayAdapter } from '../adapter/replayAdapter';
import { CodeReview } from '../components/replay/CodeReview';
import { createSyntheticReplayExport } from '../fixtures/syntheticHistory';
import { changeAtCheckpoint, fileEvidence, indexReviewChanges } from '../replay/reviewEvidence';
import type { ChangedFileView, ReplayExportV2 } from '../replay/types';

const patch = '@@ -1 +1 @@\n-old\n+new';
const changed = (path: string, values: Partial<ChangedFileView> = {}): ChangedFileView => ({
  path,
  change: 'modified',
  before_sha256: null,
  after_sha256: null,
  unified_diff: patch,
  ...values,
});

function testRecording(first: ChangedFileView[], second: ChangedFileView[] = []) {
  const exported = createSyntheticReplayExport('review-test', 'codex') as unknown as ReplayExportV2;
  const entries = exported.timeline.slice(0, 2).map((entry, index) => ({
    ...entry, before_manifest_id: null, after_manifest_id: null,
    changed_files: index === 0 ? first : second,
  }));
  return { exported, entries };
}

describe('recorded file review', () => {
  it('keeps captured file versions scoped to the correct checkpoint', () => {
    const first = changed('bin/tool.py', { before_sha256: 'old', after_sha256: 'first' });
    const second = changed('bin/tool.py', { before_sha256: 'first', after_sha256: 'second' });
    const { exported, entries } = testRecording([first], [second]);
    const adapter = new ReplayAdapter({
      ...exported, timeline: entries, manifests: [],
      content_base64_by_sha256: { old: btoa('v0\n'), first: btoa('v1\n'), second: btoa('v2\n') },
    }, 'synthetic_fixture');
    const changes = indexReviewChanges(entries).get(first.path)!;
    const at = (sequence: number) => fileEvidence(adapter, first.path, sequence, changeAtCheckpoint(changes, sequence));

    expect(at(0)).toMatchObject({ before: null, after: null, source: null, patch: null });
    expect(at(1)).toMatchObject({ before: 'v0\n', after: 'v1\n', source: 'v1\n', changedAt: 1 });
    expect(at(2)).toMatchObject({ before: 'v1\n', after: 'v2\n', source: 'v2\n', changedAt: 2 });
  });

  it('uses the recorded patch when full source was reconstructed from the checkout', () => {
    const file = changed('values.py', {
      before_sha256: 'old', after_sha256: 'after',
      before_text: 'unverified old source', after_text: 'unverified current source',
      derived_from: 'recorded_patch',
      file_state: 'reconstructed_from_current_checkout_unverified',
    });
    const { exported, entries } = testRecording([file]);
    const adapter = new ReplayAdapter({
      ...exported, timeline: entries, manifests: [],
      content_base64_by_sha256: { after: btoa('unverified current source') },
    }, 'synthetic_fixture');

    expect(fileEvidence(adapter, file.path, 1, { file, sequence: 1 })).toMatchObject({
      before: null, after: null, source: null, patch,
    });
  });

  it('keeps empty recorded source and rejects invalid encoding', () => {
    const { exported } = testRecording([]);
    const adapter = new ReplayAdapter({
      ...exported, content_base64_by_sha256: { empty: '', invalid: '%', binary: '/w==' },
    }, 'synthetic_fixture');

    expect(adapter.getStoredContent('empty')).toBe('');
    expect(adapter.getStoredContent('invalid')).toBeNull();
    expect(adapter.getStoredContent('binary')).toBeNull();
  });

  it('keeps duplicate paths distinct and preserves open tabs across checkpoints', () => {
    const src = 'src/nested/common.py';
    const tests = 'tests/nested/common.py';
    const original = 'src/old.py';
    const destination = 'src/new.py';
    const { exported, entries } = testRecording(
      [changed(src), changed(tests), changed(original, { change: 'deleted' }),
        changed(destination, { change: 'added', renamed_from: original })],
      [changed(src, { unified_diff: null }), changed(tests, { change: 'deleted' })],
    );
    const adapter = new ReplayAdapter({ ...exported, timeline: entries, manifests: [] }, 'synthetic_fixture');
    const props = { adapter, entries, prompt: null, onSelectSequence: vi.fn(), onInteract: vi.fn() };
    const { rerender } = render(<CodeReview {...props} sequence={1} />);

    const rename = screen.getByRole('button', { name: `${destination} (renamed)` });
    expect(screen.queryByRole('button', { name: `${original} (deleted)` })).toBeNull();
    fireEvent.click(rename);
    expect(screen.getByText(`Renamed from ${original}`)).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: `${tests} (modified)` }));
    expect(screen.getByTestId('review-patch').textContent).toBe(patch);
    expect(screen.getByTestId('review-patch').querySelector('.review-deleted')?.textContent).toContain('-old');
    expect(screen.getByTestId('review-patch').querySelector('.review-added')?.textContent).toContain('+new');
    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    expect(screen.getByText('Historical source is unavailable at this checkpoint.')).toBeDefined();

    rerender(<CodeReview {...props} sequence={2} />);
    expect(screen.getByRole('button', { name: `Open tab ${tests}` }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: `${tests} (deleted)` })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: `Close tab ${tests}` }));
    expect(screen.queryByRole('button', { name: `Open tab ${tests}` })).toBeNull();
    expect(screen.getByRole('button', { name: `Open tab ${destination}` }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: `Open tab ${src}` })).toBeDefined();
  });

  it('renders split patch view and opens selection popover on highlighted patch text', () => {
    const file = changed('src/app.py');
    const { exported, entries } = testRecording([file]);
    const adapter = new ReplayAdapter({ ...exported, timeline: entries, manifests: [] }, 'synthetic_fixture');
    const onExplain = vi.fn();
    render(<CodeReview adapter={adapter} entries={entries} prompt={null} sequence={1}
      onSelectSequence={vi.fn()} onInteract={vi.fn()} onExplain={onExplain} />);

    fireEvent.click(screen.getByRole('button', { name: 'Split diff' }));
    const splitPatch = screen.getByTestId('review-split-patch');
    expect(splitPatch.textContent).toContain('old');
    expect(splitPatch.textContent).toContain('new');
    expect(screen.getByText('Before')).toBeDefined();
    expect(screen.getByText('After')).toBeDefined();

    const origGetSelection = window.getSelection;
    window.getSelection = (() => ({ toString: () => '-old\n+new' })) as typeof window.getSelection;
    try {
      fireEvent.mouseUp(splitPatch);
      const popover = screen.getByRole('region', { name: 'Review selection' });
      expect(popover.textContent).toContain('Selected 2 patch lines');
      fireEvent.click(within(popover).getByRole('button', { name: 'Explain change checkpoint' }));
      expect(onExplain).toHaveBeenCalledWith(1);
    } finally {
      window.getSelection = origGetSelection;
    }
  });
});
