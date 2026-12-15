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
    if (record.status === "error") throw new Halt({ type: "end", state: "failed", reason: `step "${step}" could not run` });
    return record;
  };
  const ordinary = (record: StepRecord) => {
    if (record.status !== "failed") return;
    const kind = flow.steps[record.step]?.kind;
    const state = kind === "gate" || kind === "human" || kind === "deliver" ? "needs_person" : "failed";
    throw new Halt({ type: "end", state, reason: `step "${record.step}" failed` });
  };

  const walk = (nodes: FlowNode[]) => {
    for (const node of nodes) {
      if (typeof node === "string") ordinary(take(node));
      else if ("stop" in node) throw new Halt({ type: "end", state: node.stop, reason: "the workflow stops here" });
      else if ("loop" in node) {
        const { step, onFail, max, until } = node.loop;
        for (let round = 0; ; round++) {
          const record = take(step, round ? { id: step, round } : undefined);
          // A person's gate that went unanswered is not a verdict to repair.
          if (record.status === "failed" && flow.steps[step]?.kind === "human") ordinary(record);
          if (record.status === "succeeded" && (!until || holds(until, latest))) break;
          if (round >= max!) {
            throw new Halt({ type: "end", state: "needs_person", reason: `"${step}" still fails after ${max} rounds` });
          }
          for (const id of onFail) ordinary(take(id, { id: step, round: round + 1 }));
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

function holds(condition: Condition, outputs: { [step: string]: Json }): boolean {
  const value = lookup(outputs, condition.field);
  const empty = value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);
  switch (condition.op) {
    case "empty": return empty;
    case "notEmpty": return !empty;
    case "eq": return canonical(value ?? null) === canonical(condition.value ?? null);
    case "ne": return canonical(value ?? null) !== canonical(condition.value ?? null);
  }
}
