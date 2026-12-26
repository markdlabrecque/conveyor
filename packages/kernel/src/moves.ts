// Every move the router can make in a workflow, and the most times each step can run, worked out in one place beside
// router.ts. What draws a workflow or adds up its cost reads these and never walks the flow itself. It follows route()
// in router.ts: a change to one is a change to the other. No positions, display labels or prices: those are the callers'.
import { MAX_ASKS } from "./router.ts";
import type { Condition, EndState, FlowNode, StepKind, Workflow } from "./types.ts";

/** Where a run comes from and where it goes when the flow finishes, as the ends of moves. */
export const START = "#start";
export const END = "#end";

/** Why the router takes a move. */
export type Why = "next" | "fails" | "notYet" | "merged" | "conflicts" | "nothingNew" | "afterFix" | "asks" | "approved" | "declined";

/** A place a run can be: a step (once, however often the flow names it) or a stop, whose id is `stop:N`. */
export interface Spot {
  id: string;
  step?: string;
  stop?: Exclude<EndState, "delivered">;
  kind: StepKind | EndState;
  /** Off the main line: a loop's repairs and asks, a settle's fix and review. */
  aside: boolean;
  /** The branch arms the spot sits in, outermost first: branches are numbered in flow order, arms in case order with `else` last. */
  arms: { branch: number; arm: number }[];
}

export interface Move {
  from: string;
  to: string;
  why: Why;
  /** It goes back to a spot that ran before, for another round. */
  back?: true;
  /** Taken only in this arm of a branch; `value` is left out for `else`. */
  arm?: { on: string; value?: string };
  /** The most rounds of the repair this move starts. */
  max?: number;
  /** What must hold for the run to go on past the loop. */
  until?: Condition;
  /** What the run ends as when the repair this move starts has used up its rounds. */
  then?: "needs_person";
}

export interface Moves { spots: Spot[]; moves: Move[] }

interface Exit { id: string; why?: Why; arm?: Move["arm"]; until?: Condition }

export function moves(flow: Workflow): Moves {
  const spots: Spot[] = [];
  const list: Move[] = [];
  const seen = new Set<string>();
  let stops = 0;
  let branches = 0;
  const move = (from: string, to: string, why: Why, more: Partial<Move> = {}) => list.push({ from, to, why, ...more });
  const enter = (exits: Exit[], to: string) => {
    for (const e of exits) move(e.id, to, e.why ?? "next", { ...(e.arm && { arm: e.arm }), ...(e.until && { until: e.until }) });
  };

  const walk = (nodes: FlowNode[], arms: Spot["arms"], entries: Exit[]): Exit[] => {
    const spot = (step: string, aside = false) => {
      if (seen.has(step)) return;
      seen.add(step);
      spots.push({ id: step, step, kind: flow.steps[step]!.kind, aside, arms });
    };
    let exits = entries;
    for (const node of nodes) {
      if (typeof node === "string") {
        spot(node);
        enter(exits, node);
        exits = [{ id: node }];
      } else if ("stop" in node) {
        const id = `stop:${++stops}`;
        spots.push({ id, stop: node.stop, kind: node.stop, aside: false, arms });
        enter(exits, id);
        exits = [];
      } else if ("settle" in node) {
        const { update, check, fix, review, until, max } = node.settle;
        spot(update), spot(check), spot(fix, true), spot(review, true);
        enter(exits, update);
        move(update, check, "merged");
        move(update, fix, "conflicts");
        move(check, fix, "fails", { max });
        move(fix, check, "next", { back: true });
        move(check, review, "afterFix");
        move(review, fix, "notYet", { until, max });
        // Nothing new to merge, checks that pass at once or still fail after the last fix, or a review that is done.
        exits = [{ id: update, why: "nothingNew" }, { id: check }, { id: review }];
      } else if ("loop" in node) {
        const { step, onFail, max, until, asks } = node.loop;
        spot(step);
        for (const id of onFail) spot(id, true);
        for (const ask of asks ?? []) spot(ask.step, true);
        enter(exits, step);
        let from = step;
        for (const id of onFail) {
          if (from === step) move(from, id, until ? "notYet" : "fails", { ...(max !== undefined && { max }), ...(until && { until }), then: "needs_person" });
          else move(from, id, "next");
          from = id;
        }
        for (const ask of asks ?? []) {
          move(ask.gate, ask.step, "asks");
          move(ask.step, ask.gate, "approved", { back: true });
          // A no leaves the loop's own step failed, for its fixer; any other gate still failing ends the run.
          if (ask.gate === step && onFail.length) move(ask.step, onFail[0]!, "declined");
        }
        move(from, step, "next", { back: true });
        exits = [{ id: step, ...(until && { until }) }];
      } else {
        const { on, cases, else: otherwise } = node.branch;
        const branch = branches++;
        const all: [string | undefined, FlowNode[]][] = Object.entries(cases);
        if (otherwise) all.push([undefined, otherwise]);
        const from = exits;
        exits = all.flatMap(([value, arm], index) =>
          walk(arm, [...arms, { branch, arm: index }], from.map((e) => ({ ...e, arm: { on, ...(value !== undefined && { value }) } }))));
      }
    }
    return exits;
  };

  enter(walk(flow.flow, [], [{ id: START }]), END);
  return { spots, moves: list };
}

/**
 * How often each step can run at most: a loop's step once more than its rounds (1 when unset) and each repair once per
 * round, a branch its largest arm, and a gate a person is asked about up to MAX_ASKS more times per run of it, as many as
 * the asks.
 */
export function mostVisits(flow: Workflow): Map<string, number> {
  const count = (nodes: FlowNode[]): Map<string, number> => {
    const total = new Map<string, number>();
    const add = (from: Map<string, number>) => { for (const [step, n] of from) total.set(step, (total.get(step) ?? 0) + n); };
    for (const node of nodes) {
      if (typeof node === "string") add(new Map([[node, 1]]));
      else if ("settle" in node) {
        const { update, check, fix, review, max } = node.settle;
        add(new Map([[update, 1], [check, 1 + max], [fix, max], [review, max]]));
      } else if ("loop" in node) {
        const { step, onFail, max = 1, asks } = node.loop;
        const base = new Map([[step, 1 + max], ...onFail.map((s) => [s, max] as const)]);
        const here = new Map(base);
        for (const ask of asks ?? []) {
          const runs = (base.get(ask.gate) ?? 0) * MAX_ASKS;
          here.set(ask.step, (here.get(ask.step) ?? 0) + runs);
          here.set(ask.gate, (here.get(ask.gate) ?? 0) + runs);
        }
        add(here);
      } else if ("branch" in node) {
        const widest = new Map<string, number>();
        for (const arm of [...Object.values(node.branch.cases), ...(node.branch.else ? [node.branch.else] : [])]) {
          for (const [step, n] of count(arm)) widest.set(step, Math.max(widest.get(step) ?? 0, n));
        }
        add(widest);
      }
    }
    return total;
  };
  return count(flow.flow);
}
