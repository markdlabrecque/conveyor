// Intent: CNV-29 - one reader in the kernel says where a run stands from its journal events: the open gate, the newest
// plan and its id, why a run is held, the current step, and whether the run is a revision or a catch-up. Every case is a
// hand-made list of events; no engine runs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CAP_REASON, CATCH_UP, holdCause, OUTAGE_REASON, planId, REVISE_WORKFLOWS, runKind, SqliteJournal, standing, stats,
  type Event, type NewEvent,
} from "@conveyor/kernel";

const RUN = "r-standing-1";
const HOUR = 3_600_000;

/** Events as the journal would hold them, one second apart from t=1000. */
function journal(...made: NewEvent[]): Event[] {
  return made.map((e, i) => ({ runId: RUN, seq: i + 1, at: 1000 + i * 1000, type: e.type, step: e.step ?? null, attempt: e.attempt ?? null, payload: e.payload ?? {} }));
}
const manifest = (ticket: object = {}): NewEvent => ({
  type: "run.manifest",
  payload: { manifest: { project: "p", workflow: "w", definitions: { commit: "c" }, bundle: "b", ticket: { id: "T-1", title: "t", priority: 3, ...ticket } } },
});
const started = (step: string, visit = 1, attempt = 1): NewEvent => ({ type: "step.started", step, attempt, payload: { visit, kind: "agent" } });
const finished = (step: string, output: unknown, visit = 1, status = "succeeded"): NewEvent =>
  ({ type: "step.finished", step, attempt: 1, payload: { visit, kind: "agent", status, output, final: true } });
const opened = (step: string, visit = 1, expiresAt = 10 * HOUR): NewEvent =>
  ({ type: "gate.opened", step, attempt: 1, payload: { visit, question: `${step} ${visit}?`, choices: ["approve", "reject"], expiresAt } });
const answered = (step: string, choice: string, visit = 1): NewEvent => ({ type: "gate.answered", step, payload: { visit, choice, comment: "" } });
const gateStep = (step: string, visit: number, choice: string | null, status = "succeeded"): NewEvent[] =>
  [started(step, visit), opened(step, visit), choice ? answered(step, choice, visit) : { type: "gate.expired", step, payload: { visit } }, finished(step, { choice }, visit, status)];

/** The plan, rejected; a replan, left to expire; then a retry from the plan, which plans again and asks again. */
const retriedPlan = (): NewEvent[] => [
  manifest(), { type: "run.started" },
  started("plan"), finished("plan", { summary: "A" }), ...gateStep("approve", 1, "reject"),
  started("replan"), finished("replan", { summary: "B" }), ...gateStep("approve", 2, null, "failed"),
  { type: "run.finished", payload: { state: "needs_person", reason: "no answer" } },
  { type: "run.retried", payload: { keep: 0, from: "plan" } }, { type: "run.started" },
  started("plan"), finished("plan", { summary: "C" }), started("approve"), opened("approve"),
];

test("a retry from the plan drops the replan it replaced, and the plan id names the gate open now", () => {
  const events = journal(...retriedPlan());
  const where = standing(events, 2000);
  assert.deepEqual(where.plan && { step: where.plan.step, visit: where.plan.visit, output: where.plan.output }, { step: "plan", visit: 1, output: { summary: "C" } });
  assert.equal(where.gate?.step, "approve");
  assert.equal(where.gate?.visit, 1);
  assert.equal(where.plan?.id, planId({ runId: RUN }, where.gate!));
  assert.equal(where.plan?.id, planId({ runId: RUN }, { step: "approve", visit: 1, question: "approve 1?" }));
  assert.equal(where.ended, false);
  assert.deepEqual(where.last && { step: where.last.step, visit: where.last.visit }, { step: "plan", visit: 1 });
});

test("the plan id is the gate's run, step, visit and question, and only an approve gate gives one", () => {
  const id = planId({ runId: RUN }, { step: "approve", visit: 2, question: "q" });
  assert.match(id, /^[0-9a-f]{10}$/);
  assert.notEqual(id, planId({ runId: RUN }, { step: "approve", visit: 3, question: "q" }));
  assert.notEqual(id, planId({ runId: RUN }, { step: "approve", visit: 2, question: "q2" }));
  assert.notEqual(id, planId({ runId: "r-other" }, { step: "approve", visit: 2, question: "q" }));
  const clarifying = standing(journal(manifest(), started("plan"), finished("plan", { question: "which?" }), started("clarify"), opened("clarify")), 0);
  assert.equal(clarifying.gate?.step, "clarify");
  assert.equal(clarifying.plan?.id, null);
});

test("a hold says its cause, from the payload or from the reason an older journal wrote", () => {
  const held = (payload: { [key: string]: unknown }) => standing(journal(manifest(), { type: "run.held", payload }));
  const outage = held({ cause: "outage", reason: `${OUTAGE_REASON}: no new run starts until it answers again` }).hold;
  assert.deepEqual(outage, { cause: "outage", parked: false, reason: `${OUTAGE_REASON}: no new run starts until it answers again`, since: 2000, resumeAt: null, step: null });
  assert.equal(held({ reason: `${OUTAGE_REASON}: no new run starts` }).hold?.cause, "outage");
  assert.equal(held({ reason: `${CAP_REASON} $5 reached` }).hold?.cause, "cap");
  assert.equal(held({ cause: "cap", reason: "anything" }).hold?.cause, "cap");

  const parked = standing(journal(manifest(), { type: "run.started" }, started("implement"),
    { type: "run.parked", step: "implement", payload: { visit: 1, step: "implement", resumeAt: 99_000, reason: "usage limit at \"implement\"; goes on later" } }));
  assert.deepEqual(parked.hold, { cause: "limit", parked: true, reason: "usage limit at \"implement\"; goes on later", since: 4000, resumeAt: 99_000, step: "implement" });
  const lost = standing(journal(manifest(), { type: "run.parked", payload: { step: "plan", resumeAt: 5, reason: `${OUTAGE_REASON} at "plan": down` } }));
  assert.equal(lost.hold?.cause, "outage");

  assert.equal(standing(journal(manifest(), { type: "run.held", payload: { reason: CAP_REASON } }, { type: "run.started" })).hold, null);
  assert.equal(standing(journal(manifest(), { type: "run.parked", payload: { reason: "usage limit" } }, { type: "run.resumed" })).hold, null);
  assert.equal(holdCause(null), null);
  assert.equal(holdCause("something else"), null);
});

test("the open gate expires with time, closes when answered, and is gone once the run ends", () => {
  const asking = [manifest(), started("plan"), finished("plan", { summary: "A" }), started("approve"), opened("approve", 1, 50_000)];
  const open = standing(journal(...asking), 49_999).gate!;
  assert.deepEqual({ ...open, choices: undefined }, {
    runId: RUN, step: "approve", visit: 1, question: "approve 1?", choices: undefined, openedAt: 5000, expiresAt: 50_000, answeredAt: null, choice: null, expired: false,
  });
  assert.equal(standing(journal(...asking), 50_001).gate?.expired, true);

  const done = standing(journal(...asking, answered("approve", "approve")));
  assert.equal(done.gate, null);
  assert.deepEqual(done.answered, { step: "approve", visit: 1, choice: "approve", at: 6000 });

  const cancelled = standing(journal(...asking, { type: "run.finished", payload: { state: "cancelled" } }));
  assert.equal(cancelled.gate, null);
  assert.equal(cancelled.ended, true);
});

test("the current step runs, then waits at its gate, and is none once the run has ended", () => {
  const steps = [manifest(), { type: "run.started" } as NewEvent, started("plan"), { type: "step.finished", step: "plan", attempt: 1, payload: { visit: 1, status: "failed", final: false } } as NewEvent, started("plan", 1, 2)];
  assert.deepEqual(standing(journal(...steps)).current, { step: "plan", visit: 1, attempt: 2, status: "running", startedAt: 3000 });
  const waiting = [...steps, finished("plan", { summary: "A" }), started("approve"), opened("approve")];
  assert.deepEqual(standing(journal(...waiting)).current, { step: "approve", visit: 1, attempt: 1, status: "waiting", startedAt: 7000 });
  const ended = standing(journal(...waiting, { type: "run.finished", payload: { state: "cancelled" } }));
  assert.equal(ended.current, null);
  assert.equal(ended.last?.step, "plan");
  assert.equal(standing(journal(manifest())).current, null);
});

test("a revise manifest gives the round, a catch-up says so, and every revise workflow is a revision or a catch-up", () => {
  assert.equal(standing(journal(manifest())).revision, null);
  assert.deepEqual(standing(journal(manifest({ revise: { head: "h", round: 2 } }))).revision, { round: 2, catchUp: null });
  assert.deepEqual(standing(journal(manifest({ revise: { head: "h", round: 2, catchUp: "merge" } }))).revision, { round: 2, catchUp: "merge" });
  for (const workflow of REVISE_WORKFLOWS) assert.equal(runKind(workflow), workflow === CATCH_UP ? "catch-up" : "revision");
  assert.equal(runKind("standard"), "new");
});

test("stats count a queued run held by an unreachable model as held, as an older journal wrote it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "standing-"));
  const store = new SqliteJournal(join(dir, "journal.sqlite"));
  try {
    await store.append(RUN, manifest());
    await store.append(RUN, { type: "run.held", payload: { reason: `${OUTAGE_REASON}: no new run starts until it answers again` } });
    const whole = await stats(store, ["workflow"]);
    assert.equal(whole.runs[0]!.measures.held, 1);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
