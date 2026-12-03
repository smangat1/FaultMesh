import { createContext, useCallback, useEffect, useState } from 'react';
import type { SpectateBridge, ReplayModelStatus } from '../../spectate/types';
import { ReplayModelSetup } from './ReplayModelSetup';

const messages: Record<string, string> = {
  checking: 'Checking local AI availability…',
  setup_required: 'No local model is configured. You can still review recorded evidence.',
  model_missing: 'The configured model file is missing.',
  engine_missing: 'The local inference engine is unavailable. Install llama.cpp and make llama-server available to FaultMesh, then retry.',
  ready: 'The model file and local inference engine are available.',
  check_failed: 'FaultMesh could not check local AI setup. Retry the check.',
  skipped: 'Local AI is off for this window.',
};

export function useLocalAi(bridge?: SpectateBridge) {
  const [model, setModel] = useState<ReplayModelStatus | null>(null);
  const [checking, setChecking] = useState(Boolean(bridge?.modelStatus));
  const [skipped, setSkipped] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'choose' | 'download' | null>(null);
  const [progress, setProgress] = useState<{ downloaded: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!bridge?.modelStatus) return;
    setChecking(true);
    try {
      setModel(await bridge.modelStatus());
    } catch {
      setModel(null);
    } finally {
      setChecking(false);
    }
  }, [bridge]);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => bridge?.onNarrationEvent?.((event) => {
    if (event.scope !== 'download') return;
    if (event.event === 'progress') {
      setProgress({ downloaded: event.downloaded_bytes, total: event.total_bytes });
      return;
    }
    setBusy(null);
    setProgress(null);
    if (event.event === 'done') {
      setError(null);
      void refresh();
    } else {
      setError(event.message);
    }
  }), [bridge, refresh]);

  const status = skipped ? 'skipped' : checking ? 'checking' : model?.status ?? 'check_failed';
  const openSetup = () => setOpen(true);
  return {
    bridge, status, openSetup, open, busy, progress, error, refresh,
    message: messages[status] ?? messages.check_failed,
    filename: model?.modelFilename,
    close: () => setOpen(false),
    skip: () => { setSkipped(true); setOpen(false); },
    retry: () => { setError(null); setSkipped(false); void refresh(); },
    choose: async () => {
      if (!bridge?.chooseModel || busy) return;
      setError(null);
      setBusy('choose');
      try {
        if (await bridge.chooseModel()) {
          setSkipped(false);
          await refresh();
        }
      } catch {
        setError('The model could not be selected. Choose a readable GGUF file and try again.');
      } finally {
        setBusy(null);
      }
    },
    download: async () => {
      if (!bridge?.downloadModel || busy) return;
      setError(null);
      setSkipped(false);
      setBusy('download');
      try {
        const result = await bridge.downloadModel('qwen2.5-3b-instruct-q4-k-m');
        if (result.started || result.reason === 'already_running') return;
      } catch {
        // Keep the recovery message independent of subprocess details.
      }
      setBusy(null);
      setError('The model download could not start. Try again or choose a local GGUF file.');
    },
    cancelDownload: async () => {
      try {
        setError('Cancelling download…');
        if (!(await bridge?.cancelModelDownload?.())) setError(null);
      } catch {
        setError('The model download could not be cancelled. Try again.');
      }
    },
  };
}

export const LocalAiContext = createContext<ReturnType<typeof useLocalAi> | null>(null);

export function LocalAiSetup({ ai }: { ai: ReturnType<typeof useLocalAi> }) {
  const stateLabel = ai.status === 'checking' ? 'Checking availability'
    : ai.status === 'ready' ? 'Available on demand'
      : ai.status === 'skipped' ? 'Evidence-only review' : 'Explanations blocked';
  return <ReplayModelSetup open={ai.open} message={ai.message} stateLabel={stateLabel} busy={Boolean(ai.busy)}
    filename={ai.filename} error={ai.error} progress={ai.progress} downloading={ai.busy === 'download'}
    onChoose={ai.bridge?.chooseModel ? () => void ai.choose() : undefined}
    onDownload={ai.bridge?.downloadModel ? () => void ai.download() : undefined}
    onCancelDownload={ai.busy === 'download' && ai.bridge?.cancelModelDownload
      ? () => void ai.cancelDownload() : undefined}
    onRetry={ai.retry} retryLabel={ai.status === 'skipped' ? 'Enable Local AI' : 'Retry check'}
    checking={ai.status === 'checking'} onSkip={ai.skip} onClose={ai.close} />;
}
