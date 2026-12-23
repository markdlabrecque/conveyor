// Places a workflow's steps on a grid. The page only draws what this returns.
import type { FlowNode, Workflow } from "@conveyor/kernel";

export interface GraphNode { id: string; kind: string; col: number; row: number }
export interface GraphEdge { from: string; to: string; type: "next" | "fail" | "back"; label?: string }
export interface Graph { nodes: GraphNode[]; edges: GraphEdge[] }

interface Exit { id: string; label?: string }
interface Placed { row: number; width: number; exits: Exit[] }

export function layout(flow: Workflow): Graph {
  const graph: Graph = { nodes: [], edges: [] };
  let stops = 0;

  const add = (id: string, kind: string, col: number, row: number) => graph.nodes.push({ id, kind, col, row });
  const join = (entries: Exit[], to: string) => {
    for (const { id, label } of entries) graph.edges.push({ from: id, to, type: "next", ...(label !== undefined && { label }) });
  };

  const walk = (nodes: FlowNode[], col: number, row: number, entries: Exit[]): Placed => {
    let width = 1;
    let exits = entries;
    for (const node of nodes) {
      if (typeof node === "string") {
        add(node, flow.steps[node]!.kind, col, row++);
        join(exits, node);
        exits = [{ id: node }];
      } else if ("stop" in node) {
        const id = `stop:${++stops}`;
        add(id, node.stop, col, row++);
        join(exits, id);
        exits = [];
      } else if ("settle" in node) {
        const { update, check, fix, review } = node.settle;
        add(update, flow.steps[update]!.kind, col, row++);
        join(exits, update);
        add(check, flow.steps[check]!.kind, col, row++);
        graph.edges.push({ from: update, to: check, type: "next" });
        add(fix, flow.steps[fix]!.kind, col + 1, row++);
        add(review, flow.steps[review]!.kind, col + 1, row++);
        graph.edges.push({ from: check, to: fix, type: "fail", label: "fails" }, { from: fix, to: review, type: "next" }, { from: review, to: check, type: "back" });
        width = Math.max(width, 2);
        exits = [{ id: check }];
      } else if ("loop" in node) {
        const { step, onFail, until, asks } = node.loop;
        add(step, flow.steps[step]!.kind, col, row++);
        join(exits, step);
        let from = step;
        for (const id of onFail) {
          add(id, flow.steps[id]!.kind, col + 1, row++);
          graph.edges.push({ from, to: id, type: "fail", ...(from === step && { label: until ? "not yet" : "fails" }) });
          from = id;
        }
        // A person asked in place of the fixer: it hangs off the gate it is asked about.
        for (const ask of asks ?? []) {
          add(ask.step, flow.steps[ask.step]!.kind, col + 1, row++);
          graph.edges.push({ from: ask.gate, to: ask.step, type: "fail", label: "asks" });
        }
        graph.edges.push({ from, to: step, type: "back" });
        width = Math.max(width, 2);
        exits = [{ id: step }];
      } else {
        const arms = Object.entries(node.branch.cases);
        if (node.branch.else) arms.push(["else", node.branch.else]);
        let at = col;
        let end = row;
        const out: Exit[] = [];
        for (const [value, arm] of arms) {
          const placed = walk(arm, at, row, exits.map((e) => ({ id: e.id, label: value })));
          at += placed.width;
          end = Math.max(end, placed.row);
          out.push(...placed.exits);
        }
        width = Math.max(width, at - col);
        row = end;
        exits = out;
      }
    }
    return { row, width, exits };
  };

  walk(flow.flow, 0, 0, []);
  return graph;
}
