import type { ProjectId, UnitState } from "./domain.js";
import { getProject, listUnits, type Db } from "./store.js";
import { getProposal, listDecisions } from "./threads.js";

export interface GraphNode {
  seq: number;
  title: string;
  state: UnitState;
  repoId: string | null;
  group: string | null;
}

export interface GraphGroup {
  key: string;
  kind: "proposal" | "round";
  label: string;
  detail: string | null;
  threadId: number | null;
  decisions: { id: number; text: string }[];
}

export interface ProjectGraph {
  nodes: GraphNode[];
  // `from` comes after `to`; only edges between this project's own units.
  edges: { from: number; to: number }[];
  groups: GraphGroup[];
}

// Work units only: a plan unit is the project lead's own job, not a slice of work.
export function projectGraph(db: Db, projectId: ProjectId): ProjectGraph {
  getProject(db, projectId);
  const units = listUnits(db, projectId).filter((u) => u.type === "work");
  const seqOf = new Map(units.map((u) => [u.id, u.seq]));
  const groups = new Map<string, GraphGroup>();

  const groupOf = (u: (typeof units)[number]): string | null => {
    if (u.originProposalId !== null) {
      const key = `proposal:${u.originProposalId}`;
      if (!groups.has(key)) groups.set(key, proposalGroup(db, key, u.originProposalId));
      return key;
    }
    if (u.createdByDrainId !== null) {
      const key = `round:${u.createdByDrainId}`;
      if (!groups.has(key)) groups.set(key, roundGroup(db, key, u.createdByDrainId));
      return key;
    }
    return null;
  };

  const nodes = units.map((u): GraphNode => ({ seq: u.seq, title: u.title, state: u.state, repoId: u.repoId, group: groupOf(u) }));
  const edges = units.flatMap((u) => u.after.flatMap((d) => (seqOf.has(d) ? [{ from: u.seq, to: seqOf.get(d)! }] : [])));
  edges.sort((a, b) => a.from - b.from || a.to - b.to);
  return { nodes, edges, groups: [...groups.values()] };
}

function proposalGroup(db: Db, key: string, proposalId: number): GraphGroup {
  const p = getProposal(db, proposalId);
  const body = p.body as { summary?: unknown } | null;
  const decisions = listDecisions(db, p.threadId, { activeOnly: true })
    .filter((d) => d.createdAt <= p.createdAt)
    .map((d) => ({ id: d.id, text: d.text }));
  return {
    key,
    kind: "proposal",
    label: typeof body?.summary === "string" && body.summary.trim() ? body.summary.trim() : `Proposal ${proposalId}`,
    detail: null,
    threadId: p.threadId,
    decisions,
  };
}

function roundGroup(db: Db, key: string, drainId: number): GraphGroup {
  const row = db.prepare("SELECT delta_json FROM drains WHERE id = ?").get(drainId) as { delta_json: string | null } | undefined;
  const summary = row?.delta_json ? (JSON.parse(row.delta_json) as { summary?: string }).summary?.trim() : "";
  return { key, kind: "round", label: `Planning round ${drainId}`, detail: summary || null, threadId: null, decisions: [] };
}
