import { useId, useState, type ReactNode } from "react";

export function CollapsibleSection({ storageKey, title, count, children }: { storageKey: string; title: string; count: number; children: ReactNode }) {
  const contentId = useId();
  const key = `yagura.disclosure.${storageKey}`;
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(key) === "open";
    } catch {
      return false;
    }
  });
  const toggle = () => {
    setOpen(!open);
    try {
      localStorage.setItem(key, open ? "closed" : "open");
    } catch {
      // The disclosure still works when storage is unavailable.
    }
  };

  if (!count) return null;
  return (
    <section>
      <h2 className="h2 disclosure-heading">
        <button type="button" aria-expanded={open} aria-controls={contentId} onClick={toggle}>
          <span aria-hidden="true" className="disclosure-marker" />
          {title} ({count})
        </button>
      </h2>
      <div id={contentId} hidden={!open}>
        {open && children}
      </div>
    </section>
  );
}
