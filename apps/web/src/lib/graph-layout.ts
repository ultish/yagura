import type { GraphGroup, GraphNode, ProjectGraph } from "@yagura/core";

export const NODE_W = 220;
export const NODE_H = 54;
const GAP_X = 70;
const GAP_Y = 16;
const PAD = 16;
const HEAD = 56;
const BAND_GAP = 28;
const MARGIN = 12;

export interface PlacedNode extends GraphNode {
  layer: number;
  x: number;
  y: number;
}
export interface PlacedBox {
  group: GraphGroup;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface PlacedEdge {
  from: number;
  to: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}
export interface GraphLayout {
  nodes: PlacedNode[];
  boxes: PlacedBox[];
  edges: PlacedEdge[];
  width: number;
  height: number;
}

// Columns come from the after-edges. Each group is a horizontal band holding its units, so a box never contains a unit of another group.
export function layoutGraph(g: ProjectGraph): GraphLayout {
  const deps = new Map<number, number[]>();
  for (const e of g.edges) deps.set(e.from, [...(deps.get(e.from) ?? []), e.to]);
  const layers = new Map<number, number>();
  const layerOf = (seq: number, seen: Set<number> = new Set()): number => {
    const known = layers.get(seq);
    if (known !== undefined) return known;
    if (seen.has(seq)) return 0;
    seen.add(seq);
    const l = Math.max(-1, ...(deps.get(seq) ?? []).map((d) => layerOf(d, seen))) + 1;
    layers.set(seq, l);
    return l;
  };
  for (const n of g.nodes) layerOf(n.seq);
  const columns = Math.max(1, ...[...layers.values()].map((l) => l + 1));
  const innerW = columns * NODE_W + (columns - 1) * GAP_X;

  const bands: { group: GraphGroup | null; nodes: typeof g.nodes }[] = g.groups
    .map((group) => ({ group: group as GraphGroup | null, nodes: g.nodes.filter((n) => n.group === group.key) }))
    .filter((b) => b.nodes.length);
  const loose = g.nodes.filter((n) => !g.groups.some((x) => x.key === n.group));
  if (loose.length) bands.push({ group: null, nodes: loose });
  bands.sort((a, b) => (a.group === null ? 1 : 0) - (b.group === null ? 1 : 0) || a.nodes[0]!.seq - b.nodes[0]!.seq);

  const nodes: PlacedNode[] = [];
  const boxes: PlacedBox[] = [];
  let top = MARGIN;
  for (const band of bands) {
    const rowOf = new Map<number, number>();
    const inset = band.group ? PAD : 0;
    const head = band.group ? HEAD : 0;
    let rows = 0;
    for (const n of band.nodes) {
      const l = layers.get(n.seq)!;
      const row = rowOf.get(l) ?? 0;
      rowOf.set(l, row + 1);
      rows = Math.max(rows, row + 1);
      nodes.push({ ...n, layer: l, x: MARGIN + inset + l * (NODE_W + GAP_X), y: top + head + row * (NODE_H + GAP_Y) });
    }
    const h = head + rows * NODE_H + (rows - 1) * GAP_Y + inset;
    if (band.group) boxes.push({ group: band.group, x: MARGIN, y: top, w: innerW + 2 * inset, h });
    top += h + BAND_GAP;
  }

  const placed = new Map(nodes.map((n) => [n.seq, n]));
  const edges = g.edges.map((e): PlacedEdge => {
    const a = placed.get(e.to)!;
    const b = placed.get(e.from)!;
    return { ...e, x1: a.x + NODE_W, y1: a.y + NODE_H / 2, x2: b.x, y2: b.y + NODE_H / 2 };
  });
  return { nodes: nodes.sort((a, b) => a.seq - b.seq), boxes, edges, width: innerW + 2 * PAD + 2 * MARGIN, height: top - BAND_GAP + MARGIN };
}
