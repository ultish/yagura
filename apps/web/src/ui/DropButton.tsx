import { useState } from "react";
import { api } from "../api";
import { ConfirmDialog } from "./ConfirmDialog";
import { useAction } from "./rows";

export function DropButton({
  projectId,
  seq,
  agent,
  className = "",
  onDone,
}: {
  projectId: string;
  seq: number;
  agent: string | null;
  className?: string;
  onDone?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const action = useAction();
  return (
    <>
      <button className={`btn${className ? ` ${className}` : ""}`} type="button" onClick={() => setOpen(true)}>
        Drop
      </button>
      <ConfirmDialog
        open={open}
        title={`Drop U${seq}?`}
        confirmLabel={`Drop U${seq}`}
        busy={action.busy}
        error={action.error}
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          action.run(async () => {
            await api(`/api/projects/${projectId}/units/${seq}/cancel`, { body: { reason } });
            setOpen(false);
            onDone?.();
          })
        }
      >
        <p>{agent && `This stops the ${agent}. `}The unit is dropped for good: no agent works on it again, and its open pull or merge request is closed.</p>
        <input aria-label="Why drop it?" placeholder="Why drop it? (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
      </ConfirmDialog>
    </>
  );
}
