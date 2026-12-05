import type { ReactNode } from "react";

// The save row of a form with several fields. It sticks to the bottom of the screen while the form is taller than the window, and says so
// when there is something to save, so it is not missed when the button would otherwise sit far below.
export function SaveBar({
  label = "Save",
  dirty,
  busy,
  saved,
  error,
  children,
}: {
  label?: string;
  dirty: boolean;
  busy: boolean;
  saved: boolean;
  error: string | null;
  children?: ReactNode;
}) {
  return (
    <div className={`savebar${dirty ? " dirty" : ""}`}>
      <button className="btn sm lamp" type="submit" disabled={!dirty || busy}>
        {label}
      </button>
      {dirty && !error && <span className="muted">Unsaved changes</span>}
      {saved && !dirty && <span className="s-pine">Saved.</span>}
      {error && <span className="s-bell">{error}</span>}
      {children}
    </div>
  );
}
