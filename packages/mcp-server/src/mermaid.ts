// A workflow's graph as a Mermaid flowchart, drawn from the same plain data the
// runner walks. With a run, each step also shows where it got to.
import type { FlowNode, Workflow } from "@conveyor/kernel";

export interface StepNumbers {
  status: "running" | "succeeded" | "failed" | "error" | "waiting";
  visits: number;
  attempts: number;
  durationMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  turns: number;
}

interface Exit { from: string; label?: string }

const text = (value: string) => value.replaceAll('"', "#quot;").replaceAll("\n", " ");

function describe(numbers: StepNumbers): string {
  const parts: string[] = [numbers.status];
  if (numbers.visits > 1) parts.push(`${numbers.visits} visits`);
  if (numbers.attempts > numbers.visits) parts.push(`${numbers.attempts} attempts`);
  if (numbers.durationMs) parts.push(`${(numbers.durationMs / 1000).toFixed(1)}s`);
  if (numbers.costUsd) parts.push(`$${numbers.costUsd.toFixed(4)}`);
  return parts.join(", ");
}

export function mermaid(workflow: Workflow, run?: { [step: string]: StepNumbers }): string {
  const lines: string[] = [];
  const ids = new Map<string, string>();
  const ends = new Set<string>();
  const id = (step: string) => {
    let found = ids.get(step);
    if (!found) {
      ids.set(step, (found = `s${ids.size}`));
      const numbers = run?.[step];
      const label = `${step} (${workflow.steps[step]?.kind})${numbers ? `<br/>${describe(numbers)}` : ""}`;
      lines.push(`  ${found}["${text(label)}"]${numbers ? `:::${numbers.status}` : ""}`);
    }
    return found;
  };
  const end = (state: string) => {
    if (!ends.has(state)) {
      ends.add(state);
      lines.push(`  end_${state}(["${state}"])`);
    }
    return `end_${state}`;
  };
  const edge = (from: string, to: string, label?: string, arrow = "-->") =>
    lines.push(`  ${from} ${arrow}${label ? `|"${text(label)}"|` : ""} ${to}`);
  const enter = (entries: Exit[], to: string) => entries.forEach((e) => edge(e.from, to, e.label));

  const walk = (nodes: FlowNode[], entries: Exit[]): Exit[] => {
    for (const node of nodes) {
      if (typeof node === "string") {
        const step = id(node);
        enter(entries, step);
        entries = [{ from: step }];
      } else if ("stop" in node) {
        enter(entries, end(node.stop));
        entries = [];
      } else if ("settle" in node) {
        const { update, check, fix, review, max } = node.settle;
        const [merge, gate, repair, look] = [id(update), id(check), id(fix), id(review)];
        enter(entries, merge);
        edge(merge, gate, "merged cleanly");
        edge(merge, repair, "conflicts");
        edge(gate, repair, `fails, at most ${max} ${max === 1 ? "round" : "rounds"}`, "-.->");
        edge(repair, gate, undefined, "-.->");
        edge(gate, look, "after a fix", "-.->");
        entries = [{ from: merge, label: "nothing new" }, { from: gate }, { from: look }];
      } else if ("loop" in node) {
        const { step, onFail, max, until } = node.loop;
        const head = id(step);
        enter(entries, head);
        const goal = until ? `${until.field} ${until.op}${until.value === undefined ? "" : ` ${JSON.stringify(until.value)}`}` : "passed";
        let last = head;
        for (const [index, repair] of onFail.entries()) {
          const next = id(repair);
          edge(last, next, index ? undefined : `until ${goal}, at most ${max} ${max === 1 ? "round" : "rounds"}, then needs_person`, "-.->");
          last = next;
        }
        for (const ask of node.loop.asks ?? []) edge(id(ask.gate), id(ask.step), "a person is asked first", "-.->");
        edge(last, head, undefined, "-.->");
        entries = [{ from: head, label: goal }];
      } else {
        const { on, cases } = node.branch;
        const arms: [string, FlowNode[]][] = Object.entries(cases).map(([value, arm]) => [`${on} = ${value}`, arm]);
        if (node.branch.else) arms.push([`${on} otherwise`, node.branch.else]);
        entries = arms.flatMap(([label, arm]) => walk(arm, entries.map((e) => ({ from: e.from, label }))));
      }
    }
    return entries;
  };

  lines.push('  start(["start"])');
  const exits = walk(workflow.flow, [{ from: "start" }]);
  if (exits.length) enter(exits, end("delivered"));
  if (run) {
    lines.push(
      "  classDef succeeded stroke:#2e7d32,stroke-width:2px",
      "  classDef failed stroke:#c62828,stroke-width:2px",
      "  classDef error stroke:#c62828,stroke-width:4px",
      "  classDef running stroke:#1565c0,stroke-width:4px",
      "  classDef waiting stroke:#ef6c00,stroke-width:4px",
    );
  }
  return ["flowchart TD", ...lines].join("\n");
}
