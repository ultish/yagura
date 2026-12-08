import { X } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

// A panel that slides in over the page from one edge. It is a <dialog>; modal (the default), the browser holds focus inside it, closes it on
// Escape, dims and blocks the page behind it, and the backdrop closes it with a click. With modal={false} the page behind stays usable.
// The caller keeps `open` and a button that sets it.
export function Slideout({
  id,
  open,
  onClose,
  label,
  side = "right",
  modal = true,
  className,
  children,
}: {
  id?: string;
  open: boolean;
  onClose: () => void;
  label: string;
  side?: "left" | "right";
  modal?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (d.open && (!open || d.matches("[data-modal]") !== modal)) d.close();
    if (open && !d.open) {
      d.toggleAttribute("data-modal", modal);
      if (modal) d.showModal();
      else d.show();
    }
  }, [open, modal]);
  return (
    <dialog
      id={id}
      ref={dialog}
      className={`slideout slideout-${side}${className ? ` ${className}` : ""}`}
      aria-label={label}
      // The close event arrives late: a panel reopened in the other mode is still open and must not be reported closed.
      onClose={(e) => !e.currentTarget.open && onClose()}
      onKeyDown={(e) => {
        if (!modal && e.key === "Escape" && !e.defaultPrevented) onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="slideout-panel">
        <div className="slideout-head">
          <span className="serif slideout-title">{label}</span>
          <button type="button" className="slideout-close" aria-label={`Close ${label.toLowerCase()}`} onClick={onClose}>
            <X size={20} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
        <div className="slideout-body">{children}</div>
      </div>
    </dialog>
  );
}
