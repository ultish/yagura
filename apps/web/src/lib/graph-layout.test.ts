import { describe, expect, it } from "vitest";
import { NODE_H, NODE_W, layoutGraph } from "./graph-layout";

const node = (seq: number, group: string | null) => ({ seq, title: `u${seq}`, state: "waiting" as const, repoId: "r", group });
const group = (key: string) => ({ key, kind: "round" as const, label: key, detail: null, threadId: null, decisions: [] });

describe("layoutGraph", () => {
  const g = layoutGraph({
    nodes: [node(1, "a"), node(2, "a"), node(3, "b"), node(4, null), node(5, "a")],
    edges: [
      { from: 2, to: 1 },
      { from: 3, to: 2 },
      { from: 5, to: 1 },
    ],
    groups: [group("a"), group("b")],
  });
  const at = (seq: number) => g.nodes.find((n) => n.seq === seq)!;

  it("puts a unit one column right of the furthest unit it comes after", () => {
    expect([1, 2, 3, 4, 5].map((s) => at(s).layer)).toEqual([0, 1, 2, 0, 1]);
    expect(at(2).x).toBeGreaterThan(at(1).x + NODE_W);
  });

  it("draws one box per group around exactly its units, and no box for ungrouped units", () => {
    expect(g.boxes.map((b) => b.group.key)).toEqual(["a", "b"]);
    for (const b of g.boxes) {
      const inside = g.nodes.filter((n) => n.x >= b.x && n.x + NODE_W <= b.x + b.w && n.y >= b.y && n.y + NODE_H <= b.y + b.h).map((n) => n.seq);
      expect(inside).toEqual(g.nodes.filter((n) => n.group === b.group.key).map((n) => n.seq));
    }
    expect(at(4).group).toBeNull();
  });

  it("keeps boxes apart and every node inside the canvas", () => {
    const [a, b] = g.boxes;
    expect(a!.y + a!.h).toBeLessThan(b!.y);
    for (const n of g.nodes) expect(n.y + NODE_H).toBeLessThanOrEqual(g.height);
  });

  it("gives each edge the end points of the two nodes it joins", () => {
    const e = g.edges.find((x) => x.from === 3)!;
    expect(e.x1).toBe(at(2).x + NODE_W);
    expect(e.y1).toBe(at(2).y + NODE_H / 2);
    expect(e.x2).toBe(at(3).x);
  });

  it("lays out an empty project", () => {
    expect(layoutGraph({ nodes: [], edges: [], groups: [] })).toMatchObject({ nodes: [], boxes: [] });
  });
});
