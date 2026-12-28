// Intent: CNV-29's two bugs, through the real Now page code with a journal built by hand. (1) After a retry from the plan,
// the page showed the replan the retry had replaced, while Approve applied to the new plan. (2) A run held for an
// unreachable model showed as plain "In line" with no reason. The run's files hold no bundle, so its project is unknown.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { Artifacts, LINKS_RUN, OUTAGE_REASON, planId, SqliteJournal, type NewEvent } from "@conveyor/kernel";
import { chains, now, nowCache, type NowTicket } from "../src/now.ts";
// @ts-expect-error The page's own script, served as it is.
import { heldLabel, status } from "../page/now.js";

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
  assert.equal(ticket.heldBy, "outage");
});

test("a run held by the daily cap says so", async () => {
  const { ticket } = await page([manifest, { type: "run.held", payload: { reason: "daily cap $0 reached: no new run starts today", cause: "cap" } }]);
  assert.equal(ticket.state, "held");
  assert.equal(ticket.heldBy, "cap");
});

// CNV-103: a held card names why it is held, and never blames the daily cap for an outage.
test("a held card's label names its cause", () => {
  const card = (heldBy?: string) => ({ state: "held", revision: null, resumeAt: null, ...(heldBy ? { heldBy } : {}) });
  assert.equal(status(card("cap")), "Held by the daily cap");
  assert.equal(status(card("outage")), "Model unreachable");
  assert.doesNotMatch(status(card("outage")), /daily cap/);
  assert.equal(status(card("links")), "Waiting");
  assert.equal(status(card()), "Held");
  assert.equal(heldLabel(card("limit")), "Held");
});

// CNV-113: which tickets wait for which, from the links in the journal.
const ref = (ticket: string) => ({ project: "pilot", ticket });
const of = (id: string, workflow = "standard"): NewEvent => ({
  type: "run.manifest",
  payload: { manifest: { project: "pilot", workflow, definitions: { commit: "c" }, bundle: "missing", ticket: { id, title: id, priority: 3 } } },
});
const added = (blocked: string, blocker: string): NewEvent => ({ type: "link.added", payload: { blocked: ref(blocked), blocker: ref(blocker), via: "ticket" } });
const done = (blocked: string, blocker: string): NewEvent => ({ type: "link.done", payload: { blocked: ref(blocked), blocker: ref(blocker) } });
const held = (...waits: string[]): NewEvent => ({ type: "run.held", payload: { reason: `waits for ${waits.join(", ")}`, cause: "links", waitsFor: waits } });

/** The Now page's tickets keyed by ticket id, after each run's events (a run's first event names its ticket) and these link events. */
async function board(runs: Record<string, NewEvent[]>, linkEvents: NewEvent[]): Promise<Record<string, NowTicket>> {
  const dir = mkdtempSync(join(tmpdir(), "now-journal-"));
  folders.push(dir);
  let clock = 1_000_000;
  const store = new SqliteJournal(join(dir, "journal.sqlite"), () => (clock += 1000));
  try {
    for (const [runId, events] of Object.entries(runs)) for (const e of events) await store.append(runId, e);
    for (const e of linkEvents) await store.append(LINKS_RUN, e);
    const { tickets } = await now(store, new Artifacts(join(dir, "artifacts")), nowCache(), "https://git.example.com/");
    return Object.fromEntries(tickets.map((t) => [t.ticket, t]));
  } finally {
    await store.close();
  }
}

test("a held run waits for its open blockers, each with its state on the page", async () => {
  const t = await board({
    r1: [of("GH-1"), held("GH-2", "GH-3", "GH-4", "GH-99")],
    r2: [of("GH-2"), { type: "run.started" }, { type: "run.finished", payload: { state: "needs_person", reason: "stuck" } }],
    r3: [of("GH-3"), { type: "run.started" }, { type: "step.started", step: "clarify", attempt: 1, payload: { visit: 1, kind: "human" } },
      { type: "gate.opened", step: "clarify", attempt: 1, payload: { visit: 1, question: "Which?", choices: ["answer"], expiresAt: LATER } }],
    r4: [of("GH-4"), { type: "run.started" }, { type: "step.started", step: "implement", attempt: 1, payload: { visit: 1, kind: "agent" } }],
  }, ["GH-2", "GH-3", "GH-4", "GH-99"].map((b) => added("GH-1", b)));
  assert.equal(t["GH-1"]!.state, "blocked");
  assert.equal(t["GH-1"]!.station, 0);
  assert.deepEqual(t["GH-1"]!.after, [
    { ...ref("GH-2"), state: "stopped" }, { ...ref("GH-3"), state: "needs you" },
    { ...ref("GH-4"), state: "building" }, { ...ref("GH-99"), state: "not started" },
  ]);
  assert.equal(t["GH-2"]!.holds, 1);
  assert.deepEqual(t["GH-2"]!.after, []);
});

test("a shared blocker in a diamond is counted once", async () => {
  const runs = Object.fromEntries(["GH-1", "GH-2", "GH-3", "GH-4"].map((id, i) => [`r${i}`, [of(id)]]));
  const t = await board(runs, [added("GH-2", "GH-1"), added("GH-3", "GH-1"), added("GH-4", "GH-2"), added("GH-4", "GH-3")]);
  assert.deepEqual([t["GH-1"]!.holds, t["GH-2"]!.holds, t["GH-3"]!.holds, t["GH-4"]!.holds], [3, 1, 1, 0]);
  assert.equal(t["GH-4"]!.state, "blocked");
  assert.equal(t["GH-1"]!.state, "line");
  // On plain objects; the walk goes through GH-2, which is not on the page.
  const plain = chains([{ ...ref("GH-1"), state: "building" as const }, { ...ref("GH-4"), state: "line" as const }],
    [{ blocked: ref("GH-2"), blocker: ref("GH-1") }, { blocked: ref("GH-4"), blocker: ref("GH-2") }]);
  assert.deepEqual(plain.map((p) => [p.holds, p.after]), [[1, []], [0, [{ ...ref("GH-2"), state: "not started" }]]]);
});

test("once every link is done, the held run is in line", async () => {
  const t = await board({ r1: [of("GH-1"), held("GH-2", "GH-3")] },
    [added("GH-1", "GH-2"), added("GH-1", "GH-3"), done("GH-1", "GH-2"), done("GH-1", "GH-3")]);
  assert.equal(t["GH-1"]!.state, "line");
  assert.equal(t["GH-1"]!.station, 0);
  assert.deepEqual(t["GH-1"]!.after, []);
});

test("a revision, or a run that has started, is not blocked by open links", async () => {
  const t = await board({
    r1: [of("GH-1"), { type: "run.started" }],
    r2: [of("GH-2"), { type: "run.started" }, { type: "run.finished", payload: { state: "delivered" } }],
    r3: [of("GH-2", "revise-merge-request")],
  }, [added("GH-1", "GH-9"), added("GH-2", "GH-9")]);
  assert.equal(t["GH-1"]!.state, "planning");
  assert.deepEqual(t["GH-1"]!.after, [{ ...ref("GH-9"), state: "not started" }]);
  assert.equal(t["GH-2"]!.runId, "r3");
  assert.notEqual(t["GH-2"]!.state, "blocked");
});
