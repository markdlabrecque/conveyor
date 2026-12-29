// Intent: CNV-85 - waiting tickets are released when their blockers merge or close. A Conveyor merge or a close (told
// on the waiting ticket) records `link.done` and the held run starts from the newest target branch; a blocker in another
// project, paused, is asked of its own tracker; one the tracker no longer has stays blocking and shows in health. A link
// added after a run started cancels it at the next poll, and the ticket goes back to waiting by itself, unless the
// blocker is already done; a link older than the run's start cancels nothing. The factory, engine, git and gates are
// real; GitHub and the model are played.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { holdCause, LINKS_RUN, loadDefinitions, removeLinks, underWay, type Event, type RunRow } from "@conveyor/kernel";
import { GitHubTickets } from "@conveyor/trackers";
import { played } from "./harness.ts";
import { commitAll, PILOT_WORKFLOW, write, type Play } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

type Extra = NonNullable<Parameters<typeof played>[6]>;
/** The pilot with its own ticket prefix, so that `convey link` finds its tickets among the factory's projects. */
async function setup(options: { extra?: Extra; play?: Play; eight?: string[] } = {}) {
  const t = await played("github", options.play ?? {}, ["alice"], undefined, undefined, undefined, { project: { id: "pilot", prefix: "PLT" }, ...options.extra });
  const eight = t.hosted.issue(8, "Dates show the wrong year", "Show the right year.", options.eight);
  return { t, run: t.start(), eight };
}
type Run = ReturnType<Awaited<ReturnType<typeof setup>>["run"]["engine"]["store"]["runs"]>;
const latest = async (run: { runs: () => Run }, ticket: string): Promise<RunRow> =>
  (await run.runs()).filter((r) => r.ticket === ticket).sort((a, b) => a.createdAt - b.createdAt).at(-1)!;
type Journaled = { engine: { store: { events: (id: string) => Promise<Event[]> } } };
const done = async (run: Journaled) =>
  (await run.engine.store.events(LINKS_RUN)).filter((e) => e.type === "link.done").map((e) => [e.payload.blocked.ticket, e.payload.blocker.ticket, e.payload.how]);
const typed = async (run: Journaled, runId: string, type: string) =>
  (await run.engine.store.events(runId)).filter((e) => e.type === type);
/** Every comment on the issue is Conveyor's: no person did anything there. */
const onlyOurs = (issue: unknown) => assert.ok((issue as { comments: { body: string }[] }).comments.every((c) => c.body.includes("<!-- conveyor-")));
/** The pilot on the standard workflow, whose plans go on without waiting. */
const standard = (made: { factory: string }) => {
  const file = join(made.factory, "factory/projects/pilot.ts");
  write(made.factory, { "factory/projects/pilot.ts": readFileSync(file, "utf8").replace(PILOT_WORKFLOW, 'workflow: "ticket-to-merge-request",') });
  commitAll(made.factory, "chore: the pilot on the standard workflow");
};

test("two linked ready tickets: the second is held and told once, then starts from the first's merged change", async () => {
  const { t, run } = await setup();
  await run.link("PLT-8", ["PLT-7"]);
  await run.tick();
  await run.tick();
  const held = await latest(run, "PLT-8");
  assert.equal(held.state, "queued");
  assert.equal(holdCause(held.reason), "links");
  assert.equal(t.commentsOf(8).filter((c) => c.startsWith("Waiting for PLT-7 before starting.")).length, 1);
  assert.equal((await typed(run, held.runId, "ticket.waits"))[0]!.payload.waitsFor.join(), "PLT-7");

  t.say("alice", `/convey approve ${t.plan()}`);
  await run.tick();
  assert.equal((await latest(run, "PLT-7")).state, "delivered");
  assert.equal((await latest(run, "PLT-8")).state, "queued");
  const change = t.head();
  t.pullInto("main", t.branch);
  t.finish("merged");
  await run.tick();
  assert.deepEqual(await done(run), [["PLT-8", "PLT-7", "merged"]]);
  const second = await latest(run, "PLT-8");
  assert.equal(second.runId, held.runId);
  assert.equal(second.state, "waiting", "started, and at its plan's approval");
  const based = (await typed(run, second.runId, "run.based"))[0]!;
  t.hosted.git("merge-base", "--is-ancestor", change, based.payload.baseCommit);
  assert.equal(t.commentsOf(8).filter((c) => c.startsWith("Waiting for")).length, 1);

  // A late link to a blocker already merged is released at once and leaves the run alone.
  await run.link("PLT-8", ["PLT-7"]);
  await run.tick();
  assert.deepEqual(await done(run), [["PLT-8", "PLT-7", "merged"], ["PLT-8", "PLT-7", "merged"]]);
  assert.deepEqual(await typed(run, second.runId, "run.cancel_requested"), []);
  assert.equal((await latest(run, "PLT-8")).state, "waiting");
});

test("a blocker closed without a merge releases the waiting ticket, which is told so", async () => {
  const { t, run } = await setup();
  await run.link("PLT-8", ["PLT-7"]);
  await run.tick();
  assert.equal((await latest(run, "PLT-8")).state, "queued");
  t.issue.state = "closed";
  await run.tick();
  assert.deepEqual(await done(run), [["PLT-8", "PLT-7", "closed"]]);
  assert.equal(t.commentsOf(8).filter((c) => c.startsWith("No longer waiting for PLT-7: it was closed without a Conveyor merge.")).length, 1);
  const second = await latest(run, "PLT-8");
  assert.equal(second.state, "waiting");
  assert.equal((await typed(run, second.runId, "run.started")).length, 1);
});

test("a blocker in a second project, which is paused, is asked of its own tracker and releases when closed", async () => {
  const { t, run } = await setup({ extra: { second: { id: "other", prefix: "OT" } } });
  const nine = t.hosted.issue(9, "Elsewhere", "Another project's ticket.", []);
  assert.deepEqual((await run.link("PLT-8", ["OT-9"])).added[0]!.blocker, { project: "other", ticket: "OT-9" });
  await run.tick();
  assert.equal((await latest(run, "PLT-8")).state, "queued");
  assert.equal(t.commentsOf(8).filter((c) => c.startsWith("Waiting for OT-9 before starting.")).length, 1);
  nine.state = "closed";
  await run.tick();
  assert.deepEqual(await done(run), [["PLT-8", "OT-9", "closed"]]);
  assert.equal((await latest(run, "PLT-8")).state, "waiting");
  assert.deepEqual(t.commentsOf(9), [], "nothing is written on the other project's ticket");
});

test("a blocker the tracker no longer has stays blocking and shows in the project's health", async () => {
  const { run } = await setup();
  await run.link("PLT-8", ["PLT-99"]);
  await run.tick();
  await run.tick();
  assert.equal((await latest(run, "PLT-8")).state, "queued");
  assert.deepEqual(await done(run), []);
  const tickets = run.health().find((h) => h.project === "pilot")!.tickets!;
  assert.deepEqual(tickets, [{ ticket: "PLT-8", error: "waits for PLT-99, which its tracker no longer has" }]);
});

test("linking a ticket whose run waits at plan approval cancels it at the next poll; it goes back to waiting with nobody acting", async (context) => {
  const { t, run } = await setup({ eight: [] });
  await run.tick();
  const first = await latest(run, "PLT-7");
  assert.equal(first.state, "waiting");
  const { added } = await run.link("PLT-7", ["PLT-8"]);
  assert.equal(await underWay(run.engine.store, added[0]!.blocked), true, "convey link and ticket_link add their note");
  const labelled: string[] = [];
  const set = GitHubTickets.prototype.setLabels;
  context.mock.method(GitHubTickets.prototype, "setLabels", async function (this: GitHubTickets, id: string, change: { add: string[]; remove: string[] }) {
    if (id === "PLT-7") labelled.push(...change.add);
    return set.call(this, id, change);
  });
  await run.once();
  assert.equal((await latest(run, "PLT-7")).state, "cancelled");
  assert.deepEqual((await typed(run, first.runId, "run.cancel_requested")).map((e) => e.payload), [{ relink: ["PLT-8"] }]);
  await run.tick();
  assert.equal(t.ours().filter((c) => c.startsWith("Cancelled because this ticket now waits for PLT-8. It goes back to waiting; nothing needs doing.")).length, 1);
  assert.ok(labelled.includes("conveyor:ready"), `labels added: ${labelled.join(", ")}`);
  assert.equal(t.labels().includes("conveyor:approval"), false);
  const next = await latest(run, "PLT-7");
  assert.notEqual(next.runId, first.runId);
  assert.equal(next.state, "queued");
  assert.equal((await typed(run, next.runId, "run.held"))[0]!.payload.cause, "links");
  assert.equal(t.ours().filter((c) => c.startsWith("Waiting for PLT-8 before starting.")).length, 1);
  assert.equal(t.ours().some((c) => c.includes("Conveyor cancelled this run")), false, "not told as an ordinary cancel");
  onlyOurs(t.issue);
});

test("linking a waiting run to a blocker that is already closed records link.done and cancels nothing", async () => {
  const { t, run, eight } = await setup({ eight: [] });
  eight.state = "closed";
  await run.tick();
  const first = await latest(run, "PLT-7");
  await run.link("PLT-7", ["PLT-8"]);
  await run.tick();
  assert.deepEqual(await done(run), [["PLT-7", "PLT-8", "closed"]]);
  assert.deepEqual(await typed(run, first.runId, "run.cancel_requested"), []);
  assert.equal((await latest(run, "PLT-7")).runId, first.runId);
  assert.equal((await latest(run, "PLT-7")).state, "waiting");
  assert.equal(t.ours().filter((c) => c.startsWith("No longer waiting for PLT-8")).length, 1);
});

test("a run that went on past its hold, as a retried one does, is not cancelled for a link older than its start", async () => {
  const { t, run } = await setup({ eight: [] });
  await run.link("PLT-7", ["PLT-8"]);
  await run.tick();
  const held = await latest(run, "PLT-7");
  assert.equal(held.state, "queued");
  assert.equal(await run.engine.drive(held.runId), "waiting");
  await run.tick();
  assert.deepEqual(await typed(run, held.runId, "run.cancel_requested"), []);
  assert.equal((await latest(run, "PLT-7")).state, "waiting");
  assert.equal(t.ours().filter((c) => c.startsWith("Waiting for")).length, 1, "told once, before it went on");
});

test("a chain of three linked tickets labelled ready together runs in order, each from the one before's merge, unattended", async () => {
  const play: Play = { alsoWrites: [{ "notes/7.md": "seven\n" }, { "notes/8.md": "eight\n" }, { "notes/9.md": "nine\n" }] };
  const { t, run } = await setup({ play, extra: { repo: standard } });
  const nine = t.hosted.issue(9, "Times show the wrong zone", "Show the right zone.");
  await run.link("PLT-8", ["PLT-7"]);
  await run.link("PLT-9", ["PLT-8"]);
  const merge = (n: number) => {
    const pull = t.hosted.pulls[n];
    t.pullInto("main", pull.head);
    t.hosted.finish(pull.number, "merged");
  };
  await run.tick();
  assert.deepEqual([(await latest(run, "PLT-7")).state, (await latest(run, "PLT-8")).state, (await latest(run, "PLT-9")).state], ["delivered", "queued", "queued"]);
  merge(0);
  await run.tick();
  assert.deepEqual([(await latest(run, "PLT-8")).state, (await latest(run, "PLT-9")).state], ["delivered", "queued"]);
  merge(1);
  await run.tick();
  assert.equal((await latest(run, "PLT-9")).state, "delivered");
  assert.deepEqual(await done(run), [["PLT-8", "PLT-7", "merged"], ["PLT-9", "PLT-8", "merged"]]);
  // Each started after the one before it was merged, and from a base that holds its change.
  const ids = await Promise.all(["PLT-7", "PLT-8", "PLT-9"].map(async (ticket) => (await latest(run, ticket)).runId));
  for (const [before, after] of [[ids[0]!, ids[1]!], [ids[1]!, ids[2]!]]) {
    const merged = (await typed(run, before, "change.outcome"))[0]!;
    const started = (await typed(run, after, "run.started"))[0]!;
    assert.ok(started.at > merged.at);
  }
  assert.match(t.hosted.git("show", `${(await typed(run, ids[2]!, "run.based"))[0]!.payload.baseCommit}:notes/8.md`), /eight/);
  for (const issue of [t.issue, t.hosted.issues.get(8), nine]) onlyOurs(issue);
});

const WHY = "It reuses the trimmed slug PLT-7 adds.";
/**
 * The played planner as the pilot's tracked runs meet it: each plan records the tickets it was offered, and PLT-8's plan
 * says it waits for PLT-7 whenever PLT-7 is offered.
 */
function planner(t: Awaited<ReturnType<typeof setup>>["t"]) {
  const plans: { ticket: string; offered: string[] }[] = [];
  const run = t.model.backend.run.bind(t.model.backend);
  t.model.backend.run = async (call) => {
    const done = await run(call);
    if (call.agent.name !== "planner") return done;
    const ticket = String((call.input.ticket as { id: string }).id);
    const offered = ((call.input.inFlight ?? []) as { ticket: string }[]).map((i) => i.ticket);
    plans.push({ ticket, offered });
    if (ticket !== "PLT-8" || !offered.includes("PLT-7")) return done;
    return { ...done, output: { ...(done.output as object), wait_for: [{ ticket: "PLT-7", why: WHY }] } };
  };
  return plans;
}
const linksOf = async (run: Journaled): Promise<{ type: string; seq: number; [k: string]: any }[]> =>
  (await run.engine.store.events(LINKS_RUN)).map((e) => ({ ...e.payload, type: e.type, seq: e.seq }));
const together: Play = { alsoWrites: [{ "notes/7.md": "seven\n" }, { "notes/8.md": "eight\n" }] };

test("two tickets labelled ready together, the second's plan naming the first: it is held, told why, and planned again from the merge", async () => {
  const { t, run } = await setup({ play: together, extra: { repo: standard } });
  const plans = planner(t);
  await run.tick();
  assert.deepEqual(plans.find((p) => p.ticket === "PLT-8")!.offered, ["PLT-7"]);
  const added = (await linksOf(run)).filter((e) => e.type === "link.added");
  assert.equal(added.length, 1);
  assert.deepEqual([added[0]!.blocked.ticket, added[0]!.blocker.ticket, added[0]!.via, added[0]!.why], ["PLT-8", "PLT-7", "planner", WHY]);
  const first = (await run.runs()).filter((r) => r.ticket === "PLT-8").sort((a, b) => a.createdAt - b.createdAt)[0]!;
  assert.equal(first.state, "cancelled");
  assert.deepEqual((await typed(run, first.runId, "run.cancel_requested")).map((e) => e.payload), [{ relink: ["PLT-7"] }]);
  await run.tick();
  const told = t.commentsOf(8).filter((c) => c.startsWith("Cancelled because planning found this ticket should wait for PLT-7"));
  assert.equal(told.length, 1);
  for (const words of [`- PLT-7: ${WHY}`, "planned again", "convey unlink PLT-8 --after PLT-7"]) assert.ok(told[0]!.includes(words), told[0]);
  assert.equal(t.commentsOf(8).some((c) => c.startsWith("Cancelled because this ticket now waits")), false);
  const held = await latest(run, "PLT-8");
  assert.notEqual(held.runId, first.runId);
  assert.equal(held.state, "queued");
  assert.equal(holdCause(held.reason), "links");
  assert.equal((await latest(run, "PLT-7")).state, "delivered");

  const pull = t.hosted.pulls[0];
  t.pullInto("main", pull.head);
  t.hosted.finish(pull.number, "merged");
  await run.tick();
  assert.deepEqual(await done(run), [["PLT-8", "PLT-7", "merged"]]);
  const again = await latest(run, "PLT-8");
  assert.equal(again.runId, held.runId);
  const merged = (await typed(run, (await latest(run, "PLT-7")).runId, "change.outcome"))[0]!;
  assert.ok((await typed(run, again.runId, "run.started"))[0]!.at > merged.at);
  assert.match(t.hosted.git("show", `${(await typed(run, again.runId, "run.based"))[0]!.payload.baseCommit}:notes/7.md`), /seven/);
  for (const issue of [t.issue, t.hosted.issues.get(8)]) onlyOurs(issue);
});

test("a planner's link taken off with convey unlink is not offered to the next plan and is never added again", async () => {
  const { t, run } = await setup({ play: together, extra: { repo: standard } });
  const plans = planner(t);
  await run.tick();
  await run.tick();
  const held = await latest(run, "PLT-8");
  assert.equal(holdCause(held.reason), "links");
  assert.equal((await latest(run, "PLT-7")).state, "delivered", "delivered and not merged: only the unlink keeps it from the plan");
  const count = plans.length;
  await removeLinks(run.engine.store, (await loadDefinitions(t.made.factory)).definitions, "PLT-8", ["PLT-7"]);
  await run.tick();
  const later = plans.slice(count).filter((p) => p.ticket === "PLT-8");
  assert.equal(later.length, 1, "PLT-8 is planned again once unlinked");
  assert.equal(later[0]!.offered.includes("PLT-7"), false);
  const events = await linksOf(run);
  const removed = events.find((e) => e.type === "link.removed")!;
  assert.deepEqual(events.filter((e) => e.type === "link.added" && e.seq > removed.seq), []);
  assert.deepEqual(await typed(run, held.runId, "run.cancel_requested"), []);
  assert.equal((await latest(run, "PLT-8")).runId, held.runId);
  assert.equal((await latest(run, "PLT-8")).state, "delivered");
});
