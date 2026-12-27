// Where a run stands, read from its journal events alone: the one place that decides which retries count, which plan
// is the newest, which gate is open, why a run is held, the step under way, and whether the run is a revision.
// Pages and tools word the answer; none of them works these facts out from the rows themselves.
import { hashOf } from "./canonical.ts";
import type { Event, GateRow, RunRow } from "./journal.ts";
import type { Json } from "./types.ts";

/** What a held run's reason starts with, so that it is said once. */
export const CAP_REASON = "daily cap";
/** What the reason of a run parked or held by an unreachable model starts with. */
export const OUTAGE_REASON = "model unreachable";
/** What the reason of a run held while its ticket waits for other tickets starts with. */
export const LINKS_REASON = "waiting for";

/** The steps that write a plan, in the order a workflow may run them. */
export const PLAN_STEPS: readonly string[] = ["plan", "refine", "replan"];

/** Merges the target branch in with no agent, runs the gates and pushes. */
export const CATCH_UP = "revise-catch-up";
export const REVISE_WORKFLOWS = [CATCH_UP, "revise-merge-request", "revise-and-merge-base", "revise-merge-request-browser", "revise-and-merge-base-browser"];
export type RunKind = "new" | "revision" | "catch-up";
/** Whether a workflow makes a ticket's first change, revises a delivered one, or only brings it up to date. */
export const runKind = (workflow: string): RunKind =>
  workflow === CATCH_UP ? "catch-up" : REVISE_WORKFLOWS.includes(workflow) ? "revision" : "new";

/** Why a run does not go on: the daily cap, an unreachable model, a usage limit, or tickets it waits for. */
export type HoldCause = "cap" | "outage" | "limit" | "links";
/** The cause a reason sentence names; read only for journals and rows written before causes were. */
export const holdCause = (reason: string | null | undefined): HoldCause | null =>
  reason?.startsWith(OUTAGE_REASON) ? "outage" : reason?.startsWith(CAP_REASON) ? "cap" : reason?.startsWith("usage limit") ? "limit"
    : reason?.startsWith(LINKS_REASON) ? "links" : null;

/** The id a plan waiting at this gate is approved by; it changes when the plan is asked again. */
export const planId = (run: Pick<RunRow, "runId">, gate: Pick<GateRow, "step" | "visit" | "question">): string =>
  hashOf({ run: run.runId, step: gate.step, visit: gate.visit, question: gate.question }).slice(0, 10);

/**
 * The final step finishes that still count. A retry keeps the first `keep` of them
 * and the steps after it start over; the events themselves stay in the journal.
 */
export function finals(events: Event[]): Event[] {
  const kept: Event[] = [];
  for (const e of events) {
    if (e.type === "step.finished" && e.payload.final) kept.push(e);
    else if (e.type === "run.retried") kept.length = Math.min(kept.length, e.payload.keep);
  }
  return kept;
}

export type OpenGate = GateRow & { expired: boolean };
export interface Hold {
  cause: HoldCause;
  /** Parked: the run had started and goes on by itself; otherwise it is queued and held back from starting. */
  parked: boolean;
  reason: string;
  since: number;
  resumeAt: number | null;
  step: string | null;
}
export interface RunStanding {
  runId: string;
  /** A run.finished after the last retry. */
  ended: boolean;
  gate: OpenGate | null;
  /** The newest gate answered or expired. */
  answered: { step: string; visit: number; choice: string | null; at: number } | null;
  /** The newest plan that still counts, and the id to approve it by while the approve gate is open. */
  plan: { step: string; visit: number; output: Json; id: string | null } | null;
  hold: Hold | null;
  current: { step: string; visit: number; attempt: number; status: "running" | "waiting"; startedAt: number } | null;
  /** The newest finished step that still counts. */
  last: { step: string; visit: number; at: number } | null;
  revision: { round: number; catchUp: "merge" | "agent" | null } | null;
}

const RUN_LEVEL = new Set(["run.held", "run.parked", "run.started", "run.resumed", "run.retried", "run.waiting", "run.finished"]);

/** Where the run of these events stands at `now`. */
export function standing(events: Event[], now = Date.now()): RunStanding {
  const runId = events[0]?.runId ?? "";
  const key = (e: Event) => `${e.step}\n${e.payload.visit}`;
  const opened = new Map<string, Event>();
  const started = new Map<string, { first: Event; latest: Event }>();
  let ended = false;
  let answered: RunStanding["answered"] = null;
  let runLevel: Event | undefined;
  for (const e of events) {
    if (RUN_LEVEL.has(e.type)) runLevel = e;
    if (e.type === "run.finished") ended = true;
    else if (e.type === "run.retried") {
      // What was open or under way when the run ended starts over.
      ended = false;
      opened.clear();
      started.clear();
    } else if (e.type === "gate.opened") opened.set(key(e), e);
    else if (e.type === "gate.answered" || e.type === "gate.expired") {
      opened.delete(key(e));
      answered = { step: e.step!, visit: e.payload.visit, choice: e.payload.choice ?? null, at: e.at };
    } else if (e.type === "step.started") {
      const known = started.get(key(e));
      started.delete(key(e));
      started.set(key(e), { first: known?.first ?? e, latest: e });
    } else if (e.type === "step.finished" && e.payload.final) started.delete(key(e));
  }

  const open = ended ? undefined : [...opened.values()].at(-1);
  const gate: OpenGate | null = open ? {
    runId, step: open.step!, visit: open.payload.visit, question: open.payload.question, choices: open.payload.choices,
    openedAt: open.at, expiresAt: open.payload.expiresAt, answeredAt: null, choice: null, expired: now > open.payload.expiresAt,
  } : null;

  const kept = finals(events);
  const planned = kept.findLast((e) => PLAN_STEPS.includes(e.step!) && e.payload.status === "succeeded");
  const plan = planned ? {
    step: planned.step!, visit: planned.payload.visit, output: planned.payload.output as Json,
    id: gate?.step === "approve" ? planId({ runId }, gate) : null,
  } : null;

  let hold: Hold | null = null;
  if (runLevel?.type === "run.held" || runLevel?.type === "run.parked") {
    const parked = runLevel.type === "run.parked";
    const reason = String(runLevel.payload.reason ?? "");
    const cause: HoldCause = runLevel.payload.cause ?? holdCause(reason) ?? (parked ? "limit" : "cap");
    hold = { cause, parked, reason, since: runLevel.at, resumeAt: runLevel.payload.resumeAt ?? null, step: parked ? runLevel.payload.step ?? runLevel.step ?? null : null };
  }

  const under = ended ? undefined : [...started.values()].at(-1);
  const current: RunStanding["current"] = under ? {
    step: under.latest.step!, visit: under.latest.payload.visit, attempt: under.latest.attempt ?? 1, startedAt: under.first.at,
    status: gate && gate.step === under.latest.step && gate.visit === under.latest.payload.visit ? "waiting" : "running",
  } : null;

  const finished = kept.at(-1);
  const revise = events[0]?.type === "run.manifest" ? events[0].payload.manifest?.ticket?.revise : undefined;
  return {
    runId, ended, gate, answered, plan, hold, current,
    last: finished ? { step: finished.step!, visit: finished.payload.visit, at: finished.at } : null,
    revision: revise ? { round: revise.round, catchUp: revise.catchUp ?? null } : null,
  };
}
