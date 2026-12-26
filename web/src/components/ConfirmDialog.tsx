import type { ReactNode } from "react";
import { Dialog } from "./Dialog";

type Props = {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  /** What the safe choice is called, when "Cancel" would be confusing. */
  cancelLabel?: string;
  busy?: boolean;
  /** Shown when what was reviewed no longer matches the server, so the person must look again. */
  stale?: string;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * A review panel for something that takes away or loosens what the person has. Focus starts on
 * Cancel, so Enter never confirms by accident, and the confirm button says what it will do.
 */
export function ConfirmDialog({ title, children, confirmLabel, cancelLabel = "Cancel", busy, stale, error, onConfirm, onCancel }: Props) {
  return (
    <Dialog role="alertdialog" labelledBy="confirm-title" onClose={() => !busy && onCancel()} className="modal confirm" holdFocus={busy}>
      <div className="modal-body">
        <h2 id="confirm-title">{title}</h2>
        {stale && (
          <p className="form-alert" role="alert">
            {stale}
          </p>
        )}
        {error && (
          <p className="form-alert" role="alert">
            {error}
          </p>
        )}
        {children}
        <div className="confirm-actions">
          <button type="button" className="button button-quiet" data-autofocus disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button type="button" className="button danger" disabled={busy} onClick={onConfirm}>
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
