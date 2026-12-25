// Places a workflow's steps on a grid, from the moves the kernel works out. The page only draws what this returns.
import { END, moves, START, type Spot, type Why, type Workflow } from "@conveyor/kernel";

export interface GraphNode { id: string; kind: string; col: number; row: number }
export interface GraphEdge { from: string; to: string; type: "next" | "fail" | "back"; label?: string }
export interface Graph { nodes: GraphNode[]; edges: GraphEdge[] }

const FAILS = new Set<Why>(["fails", "notYet", "conflicts", "asks", "declined"]);
const LABELS: { [why in Why]?: string } = { fails: "fails", notYet: "not yet", conflicts: "conflicts", asks: "asks", declined: "declined", approved: "approved" };

export function layout(flow: Workflow): Graph {
  const found = moves(flow);
  const nodes: GraphNode[] = [];

  // Spots outside any arm at this depth take a row each, one column in when aside; the arms of one branch sit side by
  // side from the same row, each as wide as it needs, and what follows starts below the longest.
  const place = (group: Spot[], depth: number, col: number, row: number): { row: number; width: number } => {
    let width = 1;
    for (let i = 0; i < group.length;) {
      const spot = group[i]!;
      const at = spot.arms[depth];
      if (!at) {
        nodes.push({ id: spot.id, kind: spot.kind, col: col + (spot.aside ? 1 : 0), row: row++ });
        if (spot.aside) width = Math.max(width, 2);
        i++;
        continue;
      }
      const arms = new Map<number, Spot[]>();
      for (; i < group.length && group[i]!.arms[depth]?.branch === at.branch; i++) {
        const arm = group[i]!.arms[depth]!.arm;
        arms.set(arm, [...(arms.get(arm) ?? []), group[i]!]);
      }
      let x = col;
      let end = row;
      for (const arm of arms.values()) {
        const placed = place(arm, depth + 1, x, row);
        x += placed.width;
        end = Math.max(end, placed.row);
      }
      width = Math.max(width, x - col);
      row = end;
    }
    return { row, width };
  };
  place(found.spots, 0, 0, 0);

  const at = new Map(nodes.map((n) => [n.id, n]));
  // The page draws a fail edge only sideways or downward; one that climbs back up its column is drawn as a return.
  const climbs = (from: string, to: string) => { const a = at.get(from), b = at.get(to); return !!a && !!b && b.row < a.row && b.col <= a.col; };
  const edges = found.moves.filter((m) => m.from !== START && m.to !== END).map((m): GraphEdge => {
    const label = m.arm ? m.arm.value ?? "else" : LABELS[m.why];
    return { from: m.from, to: m.to, type: m.back || (FAILS.has(m.why) && climbs(m.from, m.to)) ? "back" : FAILS.has(m.why) ? "fail" : "next", ...(label !== undefined && { label }) };
  });
  return { nodes, edges };
}
