import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { createSyntheticReplayExport } from '../fixtures/syntheticHistory';
import type { ReplayRecord } from '../replay/types';
import type { HistoryImportPayload, LiveReviewEvent, SpectateBridge, SpectateEvent } from '../spectate/types';

function makeBridge() {
  const spectateCbs = new Set<(event: SpectateEvent) => void>();
  const liveReviewCbs = new Set<(event: LiveReviewEvent) => void>();
  const exportDoc = createSyntheticReplayExport('hist-session', 'codex');
  const exportText = JSON.stringify(exportDoc);

  let rejectFirstImport = true;
  let resolveSlowImport: ((value: HistoryImportPayload) => void) | null = null;
  let slowNextImport = false;

  let modelAvailable = false;
  const bridge: SpectateBridge = {
    chooseProjectFolder: vi.fn(async () => ({ handle: 'h1', name: 'FaultMesh', displayName: 'FaultMesh' })),
    startWatch: vi.fn(async () => ({ watching: true, displayName: 'FaultMesh' })),
    stopWatch: vi.fn(async () => ({ watching: false as const })),
    onSpectateEvent: vi.fn((cb) => {
      spectateCbs.add(cb);
      return () => { spectateCbs.delete(cb); };
    }),
    onLiveReview: vi.fn((cb) => {
      liveReviewCbs.add(cb);
      return () => { liveReviewCbs.delete(cb); };
    }),
    listHistory: vi.fn(async () => ({
      roots: [],
      sessions: [{
        session_id: 'hist-session',
        tool: 'codex',
        project_group_key: 'faultmesh',
        project_display_name: 'FaultMesh',
        started_at: '2026-12-02T12:00:00Z',
        ended_at: '2026-12-02T12:10:00Z',
        parse_status: 'ok' as const,
        prompt_count: 1,
        first_prompt_preview: 'Fix parser bug',
      }, {
        session_id: 'hist-session-2',
        tool: 'codex',
        project_group_key: 'faultmesh',
        project_display_name: 'FaultMesh',
        started_at: '2026-12-02T11:00:00Z',
        ended_at: '2026-12-02T11:10:00Z',
        parse_status: 'ok' as const,
        prompt_count: 1,
        first_prompt_preview: 'Second session',
      }],
    })),
    listPrompts: vi.fn(async (sessionId: string) => ({
      schema_version: 'history-prompt-index-1.1' as const,
      session_id: sessionId,
      source_file_sha256: 'abc',
      cached: false,
      prompts: [{
        prompt_id: `p-${sessionId}`,
        first_line: sessionId === 'hist-session-2' ? 'Second session' : 'Fix parser bug',
        grouping: 'prompt_turn' as const,
        start_sequence: sessionId === 'hist-session-2' ? 2 : 1,
        end_sequence: 3,
        changed_files: [],
        changed_file_count: 0,
        started_at: '2026-12-02T12:00:00Z',
        ended_at: '2026-12-02T12:05:00Z',
        test_observation: 'not_observed' as const,
      }],
    })),
    importSession: vi.fn(async (): Promise<HistoryImportPayload> => {
      if (rejectFirstImport) {
        rejectFirstImport = false;
        throw new Error('History import failed');
      }
      if (slowNextImport) {
        slowNextImport = false;
        return new Promise<HistoryImportPayload>((resolve) => { resolveSlowImport = resolve; });
      }
      return { name: 'hist-session.json', text: exportText, size: exportText.length };
    }),
    modelStatus: vi.fn(async () => ({
      status: modelAvailable ? 'ready' : 'model_missing',
      ready: modelAvailable,
      preset: 'medium-3b',
      modelFilename: 'qwen2.5-3b-instruct-q4_k_m.gguf',
      message: modelAvailable ? 'Available' : 'Missing model',
    })),
    chooseModel: vi.fn(async () => {
      modelAvailable = true;
      return { selected: true as const, modelFilename: 'qwen2.5-3b-instruct-q4_k_m.gguf' };
    }),
    startNarration: vi.fn(async () => ({ started: true as const })),
  };

  return {
    bridge,
    emitSpectate: (ev: SpectateEvent) => spectateCbs.forEach((cb) => cb(ev)),
    emitLiveReview: (ev: LiveReviewEvent) => liveReviewCbs.forEach((cb) => cb(ev)),
    setSlowNextImport: () => { slowNextImport = true; },
    resolveSlow: () => resolveSlowImport?.({ name: 'hist-session.json', text: exportText, size: exportText.length }),
  };
}

describe('Watch-to-historical navigation and async race protection', () => {
  afterEach(() => {
    delete window.faultmeshSpectate;
  });

  it('allows browsing history while watching live, handles failed load + retry, prevents stale import hijack, and returns to live', async () => {
    const env = makeBridge();
    window.faultmeshSpectate = env.bridge;
    render(<App />);

    // 1. Start watching a project
    const watchBtn = await screen.findByTestId('startup-select-project-btn');
    await act(async () => { fireEvent.click(watchBtn); });
    await waitFor(() => expect(screen.getByTestId('live-review')).toBeDefined());

    // Emit initial live activity
    act(() => {
      env.emitLiveReview({ type: 'reset', recording: 'live-rec' });
      env.emitLiveReview({
        type: 'page',
        recording: 'live-rec',
        after: 0,
        records: [{
          id: 'r1', sequence: 1, session_id: 'live-rec', captured_at: '2026-12-02T12:00:00Z',
          source_timestamp: '2026-12-02T12:00:00Z', codex_session_id: 'thread-live', turn_id: 'turn-live',
          completeness: 'complete', record_type: 'checkpoint', provenance: 'codex_rollout',
          codex_activity: 'user_prompt', prompt_text: 'Active live prompt',
        } as unknown as ReplayRecord],
        changes: {},
      });
    });

    // 2. Open historical session while live workspace is active
    const histSession = await screen.findByTestId('desktop-session-hist-session');
    fireEvent.click(histSession);
    const histPrompt = await screen.findByTestId('desktop-prompt-1');

    // 3. First prompt click fails -> shows error + Retry button
    fireEvent.click(histPrompt);
    expect(await screen.findByText('History import failed')).toBeDefined();
    const retryBtn = screen.getByRole('button', { name: 'Retry' });

    // 4. Retry succeeds -> opens historical prompt while persistent Recording indicator + Return to live stay visible
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.getByTestId('desktop-recording-indicator')).toBeDefined());
    expect(screen.getByTestId('return-to-live-btn')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Local AI' }));
    const setup = await screen.findByRole('dialog', { name: 'Local AI setup' });
    expect(within(setup).getByText(/configured model file is missing/)).toBeDefined();
    fireEvent.click(within(setup).getByRole('button', { name: 'Choose existing GGUF' }));
    expect(await within(setup).findByText(/model file and local inference engine are available/)).toBeDefined();
    expect(env.bridge.startNarration).not.toHaveBeenCalled();
    fireEvent.click(within(setup).getByRole('button', { name: 'Close' }));
    expect(screen.getByTestId('desktop-recording-indicator')).toBeDefined();

    // Live events continue arriving while viewing history
    act(() => {
      env.emitLiveReview({
        type: 'page',
        recording: 'live-rec',
        after: 1,
        records: [{
          id: 'r2', sequence: 2, session_id: 'live-rec', captured_at: '2026-12-02T12:01:00Z',
          source_timestamp: '2026-12-02T12:01:00Z', codex_session_id: 'thread-live', turn_id: 'turn-live',
          completeness: 'complete', record_type: 'checkpoint', provenance: 'codex_rollout',
          codex_activity: 'agent_message', tool_response: 'Working on live task',
        } as unknown as ReplayRecord],
        changes: {},
      });
    });

    // 5. Return to live opens the active live prompt
    fireEvent.click(screen.getByTestId('return-to-live-btn'));
    await waitFor(() => expect(screen.getByTestId('live-review')).toBeDefined());
    expect(screen.getByRole('heading', { name: 'Active live prompt' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Local AI' }));
    const liveSetup = screen.getByRole('dialog', { name: 'Local AI setup' });
    expect(within(liveSetup).getByText(/model file and local inference engine are available/)).toBeDefined();
    fireEvent.click(within(liveSetup).getByRole('button', { name: 'Continue without AI' }));
    expect(screen.getByRole('heading', { name: 'Active live prompt' })).toBeDefined();
    expect(env.bridge.modelStatus).toHaveBeenCalledTimes(2);
    expect(env.bridge.startNarration).not.toHaveBeenCalled();

    // 6. Slow history import cancelled by Return to live / onLive cannot override newer live selection
    env.setSlowNextImport();
    fireEvent.click(screen.getByTestId('desktop-session-hist-session-2'));
    const histPrompt2 = await screen.findByTestId('desktop-prompt-2');
    fireEvent.click(histPrompt2);
    await waitFor(() => expect(screen.getByText('Loading prompt…')).toBeDefined());
    fireEvent.click(screen.getByTestId('desktop-live-thread-thread-live'));
    await act(async () => { env.resolveSlow(); });
    expect(screen.getByTestId('live-review')).toBeDefined();
  });
});
