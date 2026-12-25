// A workflow's graph as a Mermaid flowchart, drawn from the moves the router can
// make, as the kernel works them out. With a run, each step also shows where it got to.
import { END, moves, START, type Condition, type Move, type Workflow } from "@conveyor/kernel";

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
  const rounds = (max: number) => `at most ${max} ${max === 1 ? "round" : "rounds"}`;
  const goal = (until?: Condition) => until ? `${until.field} ${until.op}${until.value === undefined ? "" : ` ${JSON.stringify(until.value)}`}` : "passed";
  const label = (m: Move): string | undefined => {
    if (m.arm) return m.arm.value === undefined ? `${m.arm.on} otherwise` : `${m.arm.on} = ${m.arm.value}`;
    if (m.then) return `until ${goal(m.until)}, ${rounds(m.max ?? 1)}, then ${m.then}`;
    switch (m.why) {
      case "merged": return "merged cleanly";
      case "conflicts": return "conflicts";
      case "fails": return m.max === undefined ? "fails" : `fails, ${rounds(m.max)}`;
      case "notYet": return "not yet";
      case "afterFix": return "after a fix";
      case "asks": return "a person is asked first";
      case "approved": return "approved";
      case "declined": return "declined";
      case "nothingNew": return "nothing new";
      case "next": return m.until && goal(m.until);
    }
  };

  const found = moves(workflow);
  const spots = new Map(found.spots.map((s) => [s.id, s]));
  const node = (at: string) => {
    if (at === START) return "start";
    if (at === END) return end("delivered");
    const spot = spots.get(at)!;
    return spot.stop ? end(spot.stop) : id(at);
  };
  const aside = (at: string) => spots.get(at)?.aside ?? false;
  const dashed = new Set<Move["why"]>(["fails", "notYet", "afterFix", "asks", "declined", "approved"]);
  lines.push('  start(["start"])');
  for (const m of found.moves) {
    // Moves within a loop are dashed; the ways into and out of one are not.
    const inside = m.back || dashed.has(m.why) || (m.why === "next" && aside(m.from) && aside(m.to));
    const [from, to] = [node(m.from), node(m.to)];
    edge(from, to, label(m), inside ? "-.->" : "-->");
  }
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
