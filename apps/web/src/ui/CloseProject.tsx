import { useState } from "react";
import { api, type ProjectDetail } from "../api";
import { ConfirmDialog } from "./ConfirmDialog";
import { useAction } from "./rows";

// Closing is reversible, but it stops running agents, so it asks first. A closed project shows Reopen, which needs no question.
export function CloseProject({ d, onDone }: { d: ProjectDetail; onDone: () => void }) {
  const p = d.project;
  const [asking, setAsking] = useState(false);
  const action = useAction();
  const running = d.units.reduce((n, u) => n + u.attempts.filter((a) => a.state === "running").length, 0);
  const set = (state: "open" | "closed") =>
    action.run(async () => {
      await api(`/api/projects/${p.id}/state`, { body: { state } });
      setAsking(false);
      onDone();
    });
  if (p.state === "closed")
    return (
      <>
        <button className="btn" type="button" disabled={action.busy} onClick={() => void set("open")}>
          Reopen
        </button>
        {action.error && <span className="s-bell">{action.error}</span>}
      </>
    );
  return (
    <>
      <button className="btn" type="button" onClick={() => setAsking(true)}>
        Close project
      </button>
      <ConfirmDialog
        open={asking}
        title={`Close ${p.name}?`}
        confirmLabel="Close project"
        busy={action.busy}
        error={action.error}
        onConfirm={() => void set("closed")}
        onCancel={() => setAsking(false)}
      >
        <p>
          {running > 0 ? (
            <>
              <b>
                {running} running agent{running === 1 ? "" : "s"}
              </b>{" "}
              will be stopped, and nothing more is planned or started.
            </>
          ) : (
            "Nothing is running now. Nothing more will be planned or started."
          )}
        </p>
        <p className="muted">Its units, history and open work stay as they are. You can reopen the project at any time to carry on.</p>
      </ConfirmDialog>
    </>
  );
}
