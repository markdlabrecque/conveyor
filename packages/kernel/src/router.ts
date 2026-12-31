// Routing is a pure function of the workflow and the finished steps: no clock and
// no random value. The runner, resume and replay all ask it what comes next.
import { canonical } from "./canonical.ts";
import { lookup } from "./refs.ts";
import type { Condition, EndState, FlowNode, Json, StepRecord, Workflow } from "./types.ts";

export type Decision =
  | { type: "run"; step: string; loop?: { id: string; round: number } }
  | { type: "end"; state: EndState; reason: string };

/** The history holds a step the workflow would not have run at that point. */
export class Divergence extends Error {
  index: number;
  decision: Decision;
  constructor(index: number, decision: Decision) {
    super(`history differs from the workflow at execution ${index + 1}`);
    this.index = index;
    this.decision = decision;
  }
}

/** The most times one failed gate asks a person before its failure goes on to the fixer. */
export const MAX_ASKS = 3;

export function route(flow: Workflow, history: readonly StepRecord[]): Decision {
  let cursor = 0;
  const latest: { [step: string]: Json } = {};
  class Halt {
    decision: Decision;
    constructor(decision: Decision) { this.decision = decision; }
  }

  const take = (step: string, loop?: { id: string; round: number }): StepRecord => {
    const record = history[cursor];
    const wanted: Decision = { type: "run", step, ...(loop && { loop }) };
    if (!record) throw new Halt(wanted);
    if (record.step !== step) throw new Divergence(cursor, wanted);
    cursor++;
    latest[step] = record.output;
    const revised = flow.steps[step]?.revises;
    if (revised) latest[revised] = record.output;
    // A step whose work is only evidence may fail without losing the run.
    if (record.status === "error" && !flow.steps[step]?.optional) throw new Halt({ type: "end", state: "failed", reason: `step "${step}" could not run` });
    return record;
  };
  const ordinary = (record: StepRecord) => {
    if (record.status !== "failed") return;
    // An agent's step fails only by saying that the work is too big for one change or needs packages that cannot be
    // installed; anything else is an error.
    const kind = flow.steps[record.step]?.kind;
    const state = kind === "gate" || kind === "human" || kind === "deliver" || kind === "browser" || kind === "agent" || kind === "preflight" || kind === "site" || kind === "site-update" || kind === "site-check" || kind === "site-verdict" || kind === "capture" ? "needs_person" : "failed";
    throw new Halt({ type: "end", state, reason: `step "${record.step}" failed` });
  };

  const walk = (nodes: FlowNode[]) => {
    for (const node of nodes) {
      if (typeof node === "string") ordinary(take(node));
      else if ("stop" in node) throw new Halt({ type: "end", state: node.stop, reason: "the workflow stops here" });
      else if ("settle" in node) {
        const { update, check, fix, review, until, max } = node.settle;
        const merged = take(update);
        ordinary(merged);
        const { moved, conflicts } = merged.output as { moved: boolean; conflicts: string[] };
        if (!moved) continue;
        let broken = conflicts.length > 0;
        for (let round = 0; ;) {
          if (!broken && take(check, round ? { id: check, round } : undefined).status === "succeeded") {
            // A clean merge whose checks pass needs no second review.
            if (!round) break;
            ordinary(take(review, { id: check, round }));
            if (holds(until, latest)) break;
          }
          if (round >= max) break;
          round++;
          broken = false;
          ordinary(take(fix, { id: check, round }));
        }
      } else if ("loop" in node) {
        const { step, onFail, max, until, asks, giveUp } = node.loop;
        // A gate that failed only where a person must say yes asks them first, and spends no round: a yes runs the gate
        // again, a no (asked once per question) leaves the failure to the fixer as before.
        const declined = new Set<string>();
        const asked = (first: StepRecord, at: { id: string; round: number } | undefined): StepRecord => {
          let record = first;
          for (let n = 0; n < MAX_ASKS; n++) {
            const ask = asks?.find((a) => a.gate === record.step && record.status === "failed" && !declined.has(a.step)
              && holds(a.when, { [record.step]: record.output }));
            if (!ask) break;
            const answer = take(ask.step, at);
            if (answer.status !== "succeeded") ordinary(answer);
            if ((answer.output as { choice?: Json } | null)?.choice !== "approve") {
              declined.add(ask.step);
              break;
            }
            record = take(record.step, at);
          }
          return record;
        };
        for (let round = 0; ; round++) {
          const record = asked(take(step, round ? { id: step, round } : undefined), round ? { id: step, round } : undefined);
          // A person's gate that went unanswered is not a verdict to repair.
          if (record.status === "failed" && flow.steps[step]?.kind === "human") ordinary(record);
          if (record.status === "succeeded" && (!until || holds(until, latest))) break;
          if (giveUp && holds(giveUp, latest)) {
            throw new Halt({ type: "end", state: "needs_person", reason: `"${step}" still fails and the last fix changed nothing` });
          }
          if (round >= max!) {
            throw new Halt({ type: "end", state: "needs_person", reason: `"${step}" still fails after ${max} rounds` });
          }
          for (const id of onFail) {
            const at = { id: step, round: round + 1 };
            ordinary(asked(take(id, at), at));
          }
        }
      } else {
        const value = lookup(latest, node.branch.on);
        const key = String(value);
        const arm = Object.hasOwn(node.branch.cases, key) ? node.branch.cases[key] : node.branch.else;
        if (!arm) throw new Halt({ type: "end", state: "failed", reason: `no branch for ${node.branch.on} = ${key}` });
        walk(arm);
      }
    }
  };

  let decision: Decision = { type: "end", state: "delivered", reason: "the flow finished" };
  try {
    walk(flow.flow);
  } catch (halt) {
    if (!(halt instanceof Halt)) throw halt;
    decision = halt.decision;
  }
  if (cursor < history.length) throw new Divergence(cursor, decision);
  return decision;
}

export function holds(condition: Condition, outputs: { [step: string]: Json }): boolean {
  const value = lookup(outputs, condition.field);
  const empty = value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);
  switch (condition.op) {
    case "empty": return empty;
    case "notEmpty": return !empty;
    case "eq": return canonical(value ?? null) === canonical(condition.value ?? null);
    case "ne": return canonical(value ?? null) !== canonical(condition.value ?? null);
  }
}
