import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DesktopSidebar } from '../components/replay/DesktopSidebar';
import type { HistoryPromptSummary, HistorySession, SpectateBridge } from '../spectate/types';

it('keeps genuine prompt counts stable and excludes non-prompt activity from session navigation', async () => {
  const time = '2026-11-23T12:00:00Z';
  const session: HistorySession = {
    session_id: 'older', tool: 'codex', project_group_key: 'project', project_display_name: 'Project',
    started_at: time, ended_at: time, parse_status: 'ok', prompt_count: 2,
    first_prompt_preview: '# Files pasted by the user\n"/Users/example/attachment"\n## My request:\nFix the parser',
  };
  const prompt = (sequence: number): HistoryPromptSummary => ({
    prompt_id: `prompt-${sequence}`, first_line: 'Fix the parser', grouping: 'prompt_turn',
    start_sequence: sequence, end_sequence: sequence, changed_files: [], changed_file_count: 0,
    started_at: time, ended_at: time, test_observation: 'not_observed',
  });
  const bridge: SpectateBridge = {
    chooseProjectFolder: vi.fn(), startWatch: vi.fn(), stopWatch: vi.fn(), onSpectateEvent: vi.fn(),
    listHistory: vi.fn(async () => ({
      roots: [],
      sessions: [session, {
        ...session, session_id: 'newer', ended_at: '2026-11-24T12:00:00Z',
        parse_status: 'unsupported' as const, prompt_count: 0, first_prompt_preview: null,
      }],
    })),
    listPrompts: vi.fn(async () => ({
      schema_version: 'history-prompt-index-1.1' as const,
      session_id: 'older', source_file_sha256: '', cached: false,
      prompts: [prompt(4), { ...prompt(5), first_line: null, grouping: 'recorded_events' as const }, prompt(6)],
    })),
  };
  const onPrompt = vi.fn();
  const onSession = vi.fn();
  const props = {
    bridge, onPrompt, onSession, activePrompt: null,
    live: { recording: null, generation: 0, cursor: 0, items: [], earlier: false, connection: 'starting' as const },
    liveOpen: false, watching: false, liveProject: '', liveTarget: { thread: null, prompt: null }, onLive: vi.fn(),
  };
  const { rerender } = render(<DesktopSidebar {...props} selected={null} />);
  const older = await screen.findByTestId('desktop-session-older');
  const newer = screen.getByTestId('desktop-session-newer');
  expect(screen.getAllByTestId(/^desktop-session-/)).toEqual([newer, older]);
  expect(newer.textContent).toContain('Prompts unavailable');
  expect(older.textContent).toContain('Fix the parser');
  expect(older.textContent).not.toContain('/Users/');
  const count = within(older).getByTestId('desktop-prompt-count').textContent;
  fireEvent.click(older);
  const target = onSession.mock.calls[0][0];
  rerender(<DesktopSidebar {...props} selected={target} />);
  const sameTitle = await screen.findAllByRole('button', { name: 'Fix the parser' });
  expect(sameTitle).toEqual([screen.getByTestId('desktop-prompt-4'), screen.getByTestId('desktop-prompt-6')]);
  expect(within(older).getByTestId('desktop-prompt-count').textContent).toBe(count);
  expect(count).toContain('2 prompts');
  fireEvent.click(sameTitle[1]);
  expect(onPrompt).toHaveBeenCalledWith(target, 6);
  fireEvent.click(older);
  expect(bridge.listPrompts).toHaveBeenCalledTimes(1);
});

it('expands historical session prompts while liveOpen is true and supports retry on prompt index failure', async () => {
  const time = '2026-11-23T12:00:00Z';
  const session: HistorySession = {
    session_id: 'hist-1', tool: 'codex', project_group_key: 'project', project_display_name: 'Project',
    started_at: time, ended_at: time, parse_status: 'ok', prompt_count: 1,
    first_prompt_preview: 'Refactor parser',
  };
  const prompt: HistoryPromptSummary = {
    prompt_id: 'prompt-1', first_line: 'Refactor parser', grouping: 'prompt_turn',
    start_sequence: 10, end_sequence: 15, changed_files: [], changed_file_count: 0,
    started_at: time, ended_at: time, test_observation: 'not_observed',
  };
  let failFirst = true;
  const bridge: SpectateBridge = {
    chooseProjectFolder: vi.fn(), startWatch: vi.fn(), stopWatch: vi.fn(), onSpectateEvent: vi.fn(),
    listHistory: vi.fn(async () => ({ roots: [], sessions: [session] })),
    listPrompts: vi.fn(async () => {
      if (failFirst) {
        failFirst = false;
        throw new Error('Index failed');
      }
      return {
        schema_version: 'history-prompt-index-1.1' as const,
        session_id: 'hist-1', source_file_sha256: '', cached: false, prompts: [prompt],
      };
    }),
  };
  const onSession = vi.fn();
  const onPrompt = vi.fn();
  const target = { id: 'hist-1', tool: 'codex', project: 'Project', title: 'Refactor parser', source: 'history' as const };
  const props = {
    bridge, onPrompt, onSession, activePrompt: null,
    live: { recording: 'live-rec', generation: 1, cursor: 5, items: [], earlier: false, connection: 'connected' as const },
    liveOpen: true, watching: true, liveProject: 'Project', liveTarget: { thread: null, prompt: null }, onLive: vi.fn(),
  };

  const { rerender } = render(<DesktopSidebar {...props} selected={null} />);
  const sessionBtn = await screen.findByTestId('desktop-session-hist-1');
  fireEvent.click(sessionBtn);
  expect(onSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'hist-1' }));

  rerender(<DesktopSidebar {...props} selected={target} />);
  expect((await screen.findByRole('alert')).textContent).toContain('Prompt history unavailable.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry loading prompts' }));

  const promptBtn = await screen.findByTestId('desktop-prompt-10');
  fireEvent.click(promptBtn);
  expect(onPrompt).toHaveBeenCalledWith(target, 10);
});
