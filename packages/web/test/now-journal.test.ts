// Intent: CNV-29's two bugs, through the real Now page code with a journal built by hand. (1) After a retry from the plan,
// the page showed the replan the retry had replaced, while Approve applied to the new plan. (2) A run held for an
// unreachable model showed as plain "In line" with no reason. The run's files hold no bundle, so its project is unknown.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { Artifacts, OUTAGE_REASON, planId, SqliteJournal, type NewEvent } from "@conveyor/kernel";
import { now, nowCache } from "../src/now.ts";

const RUN = "r-now-journal-1";
const LATER = Date.now() + 3_600_000;
const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** The Now page's one ticket, after these events of one run. */
async function page(events: NewEvent[]) {
  const dir = mkdtempSync(join(tmpdir(), "now-journal-"));
  folders.push(dir);
  let clock = 1_000_000;
  const store = new SqliteJournal(join(dir, "journal.sqlite"), () => (clock += 1000));
  try {
    for (const e of events) await store.append(RUN, e);
    const { tickets } = await now(store, new Artifacts(join(dir, "artifacts")), nowCache(), "https://git.example.com/");
    assert.equal(tickets.length, 1);
    return { ticket: tickets[0]!, events: await store.events(RUN) };
  } finally {
    await store.close();
  }
}

const manifest: NewEvent = {
  type: "run.manifest",
  payload: { manifest: { project: "pilot", workflow: "standard", definitions: { commit: "c" }, bundle: "missing", ticket: { id: "GH-7", title: "Seven", priority: 3 } } },
};
const step = (id: string, visit: number, output: unknown, status = "succeeded"): NewEvent[] => [
  { type: "step.started", step: id, attempt: 1, payload: { visit, kind: "agent" } },
  { type: "step.finished", step: id, attempt: 1, payload: { visit, kind: "agent", status, output, final: true } },
];
const opened = (visit: number, expiresAt = LATER): NewEvent[] => [
  { type: "step.started", step: "approve", attempt: 1, payload: { visit, kind: "human" } },
  { type: "gate.opened", step: "approve", attempt: 1, payload: { visit, question: `Approve plan ${visit}?`, choices: ["approve", "reject"], expiresAt } },
];

test("after a retry from the plan the page shows the new plan, with the id Approve applies to", async () => {
  const { ticket, events } = await page([
    manifest, { type: "run.started" },
    ...step("plan", 1, { summary: "A", steps: ["a"] }),
    ...opened(1), { type: "gate.answered", step: "approve", payload: { visit: 1, choice: "reject", comment: "no" } },
    { type: "step.finished", step: "approve", attempt: 1, payload: { visit: 1, kind: "human", status: "succeeded", output: { choice: "reject" }, final: true } },
    ...step("replan", 1, { summary: "B", steps: ["b"] }),
    ...opened(2, 0), { type: "gate.expired", step: "approve", payload: { visit: 2 } },
    { type: "step.finished", step: "approve", attempt: 1, payload: { visit: 2, kind: "human", status: "failed", output: { choice: null }, final: true } },
    { type: "run.finished", payload: { state: "needs_person", reason: "no answer before the timeout" } },
    { type: "run.retried", payload: { keep: 0, from: "plan" } }, { type: "run.started" },
    ...step("plan", 1, { summary: "C", steps: ["c"] }),
    // A poll has posted the new plan on its ticket, so it is the person's (CNV-53).
    ...opened(1), { type: "ticket.asked", step: "approve", payload: { visit: 1 } },
  ]);
  const gate = events.findLast((e) => e.type === "gate.opened")!;
  assert.equal(ticket.state, "plan");
  assert.equal(ticket.plan?.summary, "C");
  assert.deepEqual(ticket.plan?.steps, ["c"]);
  assert.equal(ticket.plan?.id, planId({ runId: RUN }, { step: "approve", visit: 1, question: gate.payload.question }));
  assert.match(ticket.text ?? "", /^C/);
});

test("a run held for an unreachable model is held in line, and says why", async () => {
  // As an older journal wrote it: the reason alone, with no cause.
  const { ticket } = await page([manifest, { type: "run.held", payload: { reason: `${OUTAGE_REASON}: no new run starts until it answers again` } }]);
  assert.equal(ticket.state, "held");
  assert.equal(ticket.station, 0);
  assert.match(ticket.text ?? "", /^model unreachable/);
});
