import { useEffect, useRef, type ReactNode } from "react";

// A small modal <dialog> that asks before something that is hard to undo. The browser holds focus inside it and Escape or the backdrop cancels.
export function ConfirmDialog({
  open,
  title,
  confirmLabel,
  confirmDisabled = false,
  busy,
  error,
  onConfirm,
  onCancel,
  children,
}: {
  open: boolean;
  title: string;
  confirmLabel: string;
  confirmDisabled?: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={dialog}
      className="confirm"
      aria-label={title}
      onClose={onCancel}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="confirm-body">
        <h2 className="serif confirm-title">{title}</h2>
        <div className="confirm-text">{children}</div>
        {error && <div className="s-bell">{error}</div>}
        <div className="confirm-actions">
          <button className="btn" type="button" autoFocus onClick={onCancel}>
            Cancel
          </button>
          <button className="btn bell" type="button" disabled={busy || confirmDisabled} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
