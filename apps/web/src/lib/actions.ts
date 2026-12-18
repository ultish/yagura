import { answerLabels, answerMeans, readRequestLabel } from "./gates";
import type { UnitAction } from "./units";

export interface ActionEntry {
  key: string;
  label: string;
  description: string;
}

export interface ActionsOf {
  actions: UnitAction[];
  planning: boolean;
  role: string;
  gates: { id: number; question: string; options: string[] }[];
  request: { forge: string; blocker: string | null } | null;
  autoMerge: { waiting: string | null } | null;
  offersAutoMerge: boolean;
}

// One entry per button on the unit page: its short label, and the whole of what it does and why it is offered.
export function actionEntries(a: ActionsOf): ActionEntry[] {
  const out: ActionEntry[] = [];
  const labels = answerLabels(a.gates);
  for (const g of a.gates) {
    if (!g.options.length)
      out.push({ key: `send-${g.id}`, label: "Send", description: `Sends your typed answer to the unit lead. Offered because it asked: ${g.question}` });
    g.options.forEach((o, i) =>
      out.push({
        key: `gate-${g.id}-${i}`,
        label: labels.get(g.id)?.[i] ?? o,
        description: `${answerMeans(o)} Offered because the unit lead asked: ${g.question}`,
      }),
    );
    out.push({
      key: `dismiss-${g.id}`,
      label: "Dismiss",
      description: `Closes the question without answering it. Offered because it is still open: ${g.question}`,
    });
  }
  if (a.request && a.gates.some((g) => g.options.length))
    out.push({ key: "read", label: readRequestLabel(a.request.forge), description: "Opens the request on its forge so you can read it before you answer." });
  if (a.offersAutoMerge || a.autoMerge)
    out.push(
      a.autoMerge
        ? {
            key: "auto-merge",
            label: "Cancel auto",
            description: `Auto-merge is on. ${a.autoMerge.waiting ? `Waiting: ${a.autoMerge.waiting}.` : "Nothing blocks it; it merges at the next check."} This cancels it.`,
          }
        : {
            key: "auto-merge",
            label: "Auto-merge",
            description: "Merges the unit by itself at the next check once nothing blocks it. Offered because the unit is ready to land.",
          },
    );
  if (a.request?.blocker) out.push({ key: "blocker", label: "Blocked", description: `Merging is blocked: ${a.request.blocker}` });
  if (a.actions.includes("retry"))
    out.push({
      key: "retry",
      label: a.planning ? "Plan again" : "Retry",
      description: a.planning
        ? "Runs the planning round again, with an optional note. Offered because the plan is stuck."
        : "Runs the unit again, with an optional note. Offered because it is stuck.",
    });
  if (a.actions.includes("stop"))
    out.push({
      key: "stop",
      label: "Stop",
      description: `Stops the ${a.role} now, with an optional note for whoever picks the unit up. Offered because an agent is running.`,
    });
  if (a.actions.includes("run-next"))
    out.push({
      key: "run-next",
      label: "Run next",
      description:
        "Gives this unit, and the unfinished units it comes after, the project's next free agent slot ahead of the others. Running agents are not stopped.",
    });
  if (a.actions.includes("unrun-next"))
    out.push({
      key: "unrun-next",
      label: "Run in order",
      description: "Takes the run-next mark off, so the unit waits its turn in creation order again. Offered because you marked it.",
    });
  if (a.actions.includes("hold"))
    out.push({
      key: "hold",
      label: "Pause",
      description: "Keeps the unit from starting or running again until you resume it. Offered because it is still open.",
    });
  if (a.actions.includes("release"))
    out.push({ key: "release", label: "Resume", description: "Lets the paused unit run again, with an optional note. Offered because you paused it." });
  if (a.actions.includes("drop"))
    out.push({
      key: "drop",
      label: "Drop",
      description: `Drops the unit for good, stopping any ${a.role} and closing its request. Asks you to confirm first.`,
    });
  if (a.actions.includes("disagree"))
    out.push({ key: "disagree", label: "Disagree…", description: "Says which line of the merged work you disagree with. Offered because the unit is merged." });
  return out;
}
