import React, { useLayoutEffect, useRef } from 'react';

interface ReplayModelSetupProps {
  open: boolean;
  message: string;
  busy: boolean;
  progress?: { downloaded: number; total: number } | null;
  filename?: string | null;
  error?: string | null;
  downloading?: boolean;
  checking?: boolean;
  stateLabel?: string;
  retryLabel?: string;
  onDownload?: () => void;
  onChoose?: () => void;
  onCancelDownload?: () => void;
  onRetry?: () => void;
  onClose?: () => void;
  onSkip: () => void;
}

export const ReplayModelSetup: React.FC<ReplayModelSetupProps> = ({
  open,
  message,
  busy,
  progress,
  onDownload,
  onChoose,
  onSkip, filename, error, downloading, onCancelDownload, onRetry, retryLabel, onClose, checking, stateLabel,
}) => {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!open || !modal) return undefined;
    const previous = document.activeElement;
    if (typeof modal.showModal === 'function') modal.showModal();
    else modal.setAttribute('open', '');
    return () => {
      if (modal.open && typeof modal.close === 'function') modal.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [open]);
  if (!open) return null;
  const total = progress?.total ?? 0;
  const downloaded = Math.min(total, Math.max(0, progress?.downloaded ?? 0));
  const percentage = total > 0 ? Math.floor(downloaded * 100 / total) : null;
  return (
    <dialog ref={dialog} className="local-ai-setup" aria-modal="true" aria-label="Local AI setup"
      onCancel={(event) => { event.preventDefault(); (onClose ?? onSkip)(); }}
      data-testid="replay-model-setup">
      <div className="local-ai-card">
        <div className="local-ai-heading">
          <h2>Local AI setup</h2>
          {onClose && <button type="button" className="btn-ghost" autoFocus onClick={onClose}>Close</button>}
        </div>
        <div className="local-ai-status" role="status">
          {stateLabel && <strong>{stateLabel}</strong>}
          <p>{message}</p>
        </div>
        {filename && <p className="local-ai-model-name">Configured model <strong>{filename}</strong></p>}
        <p className="local-ai-model-name">Selected-code explanations run on this machine. Recorded evidence remains available without AI.</p>
        {error && <p role="alert">{error}</p>}
        {(downloading || percentage !== null) && (
          <div className="local-ai-download" data-testid="replay-model-download-progress">
            <label htmlFor="local-ai-download-progress">
              {percentage === null ? 'Starting model download…'
                : downloaded === total ? 'Download received. Verifying model…'
                  : `Downloading model · ${percentage}%`}
            </label>
            <progress id="local-ai-download-progress"
              max={total || undefined} value={percentage === null ? undefined : downloaded} />
          </div>
        )}
        <div className="local-ai-actions">
          {onChoose && <button type="button" className="btn-primary" disabled={busy || checking} onClick={onChoose}>
            Choose existing GGUF
          </button>}
          {onDownload && <button type="button" className="btn-ghost" disabled={busy || checking} onClick={onDownload}>
            Download Qwen2.5 3B
          </button>}
          {onCancelDownload && <button type="button" className="btn-ghost" onClick={onCancelDownload}>Cancel download</button>}
          {onRetry && <button type="button" className="btn-ghost" disabled={busy || checking} onClick={onRetry}>{retryLabel}</button>}
          <button type="button" className="btn-ghost" onClick={onSkip}>Continue without AI</button>
        </div>
      </div>
    </dialog>
  );
};
