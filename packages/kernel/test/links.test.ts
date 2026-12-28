// Intent: CNV-84 - tickets wait for other tickets. The links fold from the journal, refused links record nothing,
// a new run of a waiting ticket stays queued, and a released run that cannot read its target branch is parked.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  addLinks, inFlight, LINKS_RUN, loadDefinitions, openLinks, removeLinks, resolveTicket, Scheduler, SqliteJournal, underWay, WaitFor, waitsFor,
  type Definitions, type Event, type Json, type Project,
} from "@conveyor/kernel";
import { scratch } from "./scratch.ts";
import { agentStandIn, forgeStandIn, library } from "./stand-ins.ts";
import { commitAll, git, sandbox, write } from "./support.ts";

const project = (id: string, tracker?: Project["tracker"]) => ({ id, repo: `../${id}`, environment: "node-24", workflow: "w", ...(tracker && { tracker }) }) as Project;
const definitions = {
  projects: {
    conveyor: project("conveyor", { kind: "github", repository: "o/conveyor" } as never),
    greeter: project("greeter", { kind: "gitlab", repository: "o/greeter" } as never),
    loose: project("loose"),
  },
} as unknown as Pick<Definitions, "projects">;

const ref = (ticket: string) => ({ project: ticket.startsWith("CNV") ? "conveyor" : "greeter", ticket });
let seq = 0;
const event = (type: Event["type"], blocked: string, blocker: string): Event =>
  ({ runId: LINKS_RUN, seq: ++seq, at: seq, type, step: null, attempt: null, payload: { blocked: ref(blocked), blocker: ref(blocker) } });

test("the links fold in order: added, minus removed or done, and open again when added after done", () => {
  const links = openLinks([
    event("link.added", "CNV-77", "CNV-76"), event("link.added", "CNV-77", "GRT-3"), event("link.added", "CNV-78", "CNV-76"),
    event("link.removed", "CNV-78", "CNV-76"), event("link.done", "CNV-77", "CNV-76"),
  ]);
  assert.deepEqual(links, [{ blocked: ref("CNV-77"), blocker: ref("GRT-3") }]);
  const again = openLinks([event("link.added", "CNV-77", "CNV-76"), event("link.done", "CNV-77", "CNV-76"), event("link.added", "CNV-77", "CNV-76")]);
  assert.deepEqual(waitsFor(again, "foundry", "CNV-77"), [ref("CNV-76")], "matched by either product name");
  assert.deepEqual(waitsFor(again, "conveyor", "CNV-76"), []);
});

test("a ticket resolves to the one project with a tracker that has it; an unknown id is an error naming it", () => {
  assert.deepEqual(resolveTicket(definitions, "GRT-4"), { project: "greeter", ticket: "GRT-4" });
  assert.deepEqual(resolveTicket(definitions, "GL-4"), { project: "greeter", ticket: "GRT-4" });
  assert.throws(() => resolveTicket(definitions, "LS-1"), /no project with a GitHub or GitLab tracker has ticket "LS-1"/);
});

async function journal(t: { after: (fn: () => Promise<void>) => void }) {
  const store = new SqliteJournal(join(scratch("links"), "journal.sqlite"));
  t.after(() => store.close());
  return store;
}

test("self-links and cycles of two and three are refused, and nothing is recorded", async (t) => {
  const store = await journal(t);
  await assert.rejects(addLinks(store, definitions, "CNV-1", ["CNV-1"], "cli"), /CNV-1 cannot wait for itself/);
  assert.deepEqual((await addLinks(store, definitions, "CNV-2", ["CNV-1"], "cli")).added, [{ blocked: ref("CNV-2"), blocker: ref("CNV-1") }]);
  await addLinks(store, definitions, "CNV-3", ["CNV-2"], "mcp");
  const before = (await store.events(LINKS_RUN)).length;
  await assert.rejects(addLinks(store, definitions, "CNV-1", ["GRT-9", "CNV-2"], "cli"), /linking CNV-1 after CNV-2 would make a cycle: CNV-1 → CNV-2 → CNV-1/);
  await assert.rejects(addLinks(store, definitions, "CNV-1", ["CNV-3"], "cli"), /would make a cycle: CNV-1 → CNV-3 → CNV-2 → CNV-1/);
  assert.equal((await store.events(LINKS_RUN)).length, before);
  // A link already open is not recorded again.
  assert.deepEqual(await addLinks(store, definitions, "CNV-2", ["CNV-1"], "cli"), { added: [], already: [{ blocked: ref("CNV-2"), blocker: ref("CNV-1") }] });
  assert.equal((await store.events(LINKS_RUN)).length, before);
  assert.equal((await store.events(LINKS_RUN))[1]!.payload.via, "mcp");
  await removeLinks(store, definitions, "CNV-2", ["CNV-1"]);
  await assert.rejects(removeLinks(store, definitions, "CNV-2", ["CNV-1"]), /CNV-2 does not wait for CNV-1/);
});

test("a blocked ticket whose newest new run is delivered is refused; rebuild() reads past the links", async (t) => {
  const store = await journal(t);
  const manifest = { project: "greeter", workflow: "fix-and-test", definitions: { commit: null }, ticket: { id: "GRT-5", priority: 3 } };
  await store.append("r-a-000001", { type: "run.manifest", payload: { manifest } });
  await store.append("r-a-000001", { type: "run.finished", payload: { state: "delivered", reason: "delivered" } });
  await addLinks(store, definitions, "GRT-6", ["GRT-5"], "cli");
  await assert.rejects(addLinks(store, definitions, "GRT-5", ["GRT-4"], "cli"), /GRT-5 is already delivered/);
  assert.equal((await store.events(LINKS_RUN)).length, 1);
  const runs = await store.runs();
  await store.rebuild();
  assert.deepEqual(await store.runs(), runs);
  assert.deepEqual(openLinks(await store.events(LINKS_RUN)), [{ blocked: ref("GRT-6"), blocker: ref("GRT-5") }]);
});

const link = (blocked: string, blocker: string) => ({ blocked: { project: "greeter", ticket: blocked }, blocker: { project: "greeter", ticket: blocker } });
const held = async (store: SqliteJournal, runId: string) => (await store.events(runId)).filter((e) => e.type === "run.held");

test("a queued new run with an open link stays queued, held once, and starts once the link is removed", async () => {
  const box = sandbox();
  const { store, engine, create } = library(box);
  const runId = await create("greeter", { id: "GRT-2" });
  await store.append(LINKS_RUN, { type: "link.added", payload: { ...link("GRT-2", "GRT-1"), via: "cli" } });
  const scheduler = new Scheduler(engine);
  await scheduler.drain();
  await scheduler.drain();
  assert.equal((await store.run(runId))!.state, "queued");
  assert.equal((await store.run(runId))!.reason, "waiting for GRT-1");
  assert.deepEqual((await held(store, runId)).map((e) => e.payload), [{ reason: "waiting for GRT-1", cause: "links", waitsFor: [link("GRT-2", "GRT-1").blocker] }]);
  await store.append(LINKS_RUN, { type: "link.removed", payload: link("GRT-2", "GRT-1") });
  await scheduler.drain();
  assert.equal((await store.run(runId))!.state, "delivered");
  await store.close();
});

test("a revision run and a run that had started are not held by links", async () => {
  const box = sandbox();
  const { store, engine, create } = library(box);
  const loaded = await loadDefinitions(box.factory);
  const graph = { ...loaded.definitions.workflows["fix-and-test"]!, id: "revise-merge-request" };
  const revision = await engine.createRun({ loaded, root: box.factory, project: "greeter", graph, ticket: { id: "GRT-2", title: "Trim spaces from slugs" } as never });
  const started = await create("greeter", { id: "GRT-2" });
  await store.append(started, { type: "run.started" });
  await store.append(started, { type: "run.finished", payload: { state: "failed", reason: "engine error: gone" } });
  await store.append(started, { type: "run.retried", payload: { keep: 0, from: null, reason: "again" } });
  await store.append(LINKS_RUN, { type: "link.added", payload: { ...link("GRT-2", "GRT-1"), via: "cli" } });
  const states = await new Scheduler(engine).drain();
  assert.equal(states.get(revision), "delivered");
  assert.equal(states.get(started), "delivered");
  assert.deepEqual([...await held(store, revision), ...await held(store, started)], []);
  await store.close();
});

test("a released run whose target branch cannot be read is parked, then starts from the newest commit", async (t) => {
  const box = sandbox();
  let broken = true;
  const forge = forgeStandIn();
  const { store, engine, create } = library(box, {
    backends: {
      agent: agentStandIn(),
      deliver: { ...forge, refresh: async () => { if (broken) throw new Error("no network"); } },
    },
  });
  const runId = await create("greeter", { id: "GRT-2" });
  await store.append(runId, { type: "run.held", payload: { reason: "waiting for GRT-1", cause: "links", waitsFor: [link("GRT-2", "GRT-1").blocker] } });
  assert.equal(await engine.drive(runId), "parked");
  const row = (await store.run(runId))!;
  assert.equal(row.reason, "the target branch could not be read: no network");
  assert.ok((row.resumeAt ?? 0) > Date.now() + 50_000);
  assert.equal((await store.events(runId)).some((e) => e.type === "run.started"), false);
  assert.equal(await engine.drive(runId), "parked", "left alone until its resume time");

  const greeter = join(box.base, "greeter");
  write(greeter, { "NOTES.md": "GRT-1 landed.\n" });
  const newest = commitAll(greeter, "feat: GRT-1");
  broken = false;
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 120_000);
  assert.equal(await engine.drive(runId), "delivered");
  const events = await store.events(runId);
  assert.equal(events.find((e) => e.type === "run.based")?.payload.baseCommit, newest);
  assert.ok(events.findIndex((e) => e.type === "run.based") < events.findIndex((e) => e.type === "run.started"));
  assert.equal(git(greeter, "rev-parse", "HEAD"), newest);
  await store.close();
});

test("cancel(runId, undefined, relink) names the tickets in run.cancel_requested; underWay is true only for an unfinished started run", async () => {
  const box = sandbox();
  const { store, engine, create } = library(box);
  const runId = await create("greeter", { id: "GRT-2" });
  const blocked = { project: "greeter", ticket: "GRT-2" };
  assert.equal(await underWay(store, blocked), false, "queued and never started");
  await store.append(runId, { type: "run.started" });
  assert.equal(await underWay(store, blocked), true);
  assert.equal(await underWay(store, { project: "greeter", ticket: "GRT-3" }), false);
  assert.equal(await engine.cancel(runId, undefined, ["GRT-1"]), "cancelled");
  assert.deepEqual((await store.events(runId)).find((e) => e.type === "run.cancel_requested")?.payload, { relink: ["GRT-1"] });
  assert.equal(await underWay(store, blocked), false, "finished");
  const plain = await create("greeter", { id: "GRT-4" });
  await engine.cancel(plain);
  assert.deepEqual((await store.events(plain)).find((e) => e.type === "run.cancel_requested")?.payload, {});
  await store.close();
});

// Intent: CNV-109 - Conveyor lists the other tickets still on their way, and a link says who made it and why.
let runNo = 0;
async function run(
  store: SqliteJournal, ticket: string,
  o: { project?: string; workflow?: string; title?: string; body?: string; plans?: [string, Json][]; state?: string; outcome?: boolean } = {},
) {
  const runId = `r-a-${String(++runNo).padStart(6, "0")}`;
  const project = o.project ?? ref(ticket).project;
  const manifest = { project, workflow: o.workflow ?? "fix-and-test", definitions: { commit: null }, ticket: { id: ticket, title: o.title ?? `${ticket} title`, body: o.body ?? `${ticket} body`, priority: 3 } };
  await store.append(runId, { type: "run.manifest", payload: { manifest } });
  for (const [step, output] of o.plans ?? []) await store.append(runId, { type: "step.finished", step, attempt: 1, payload: { final: true, status: "succeeded", visit: 1, output } });
  if (o.state) await store.append(runId, { type: "run.finished", payload: { state: o.state, reason: o.state } });
  if (o.outcome) await store.append(runId, { type: "change.outcome", payload: { outcome: "merged" } });
  return runId;
}
const self = { project: "conveyor", ticket: { id: "CNV-1" } } as never;

test("inFlight lists the newest new run of other unfinished or unmerged tickets, and leaves out the rest", async (t) => {
  const store = await journal(t);
  await run(store, "CNV-1");
  await run(store, "CNV-2");
  await run(store, "CNV-3");
  await addLinks(store, definitions, "CNV-2", ["CNV-1"], "cli");
  await addLinks(store, definitions, "CNV-3", ["CNV-2"], "cli");
  await run(store, "CNV-4");
  await run(store, "CNV-5");
  await addLinks(store, definitions, "CNV-1", ["CNV-4", "CNV-5"], "cli");
  await removeLinks(store, definitions, "CNV-1", ["CNV-4"]);
  await store.append(LINKS_RUN, { type: "link.done", payload: { blocked: ref("CNV-1"), blocker: ref("CNV-5") } });
  await run(store, "CNV-6", { state: "delivered", outcome: true });
  await run(store, "CNV-7", { state: "failed" });
  await run(store, "CNV-8", { title: "Queued", plans: [["plan", { summary: "old", files: ["a.ts"] }], ["replan", { summary: "new", files: ["b.ts", 3] }]] });
  await run(store, "GRT-1", { state: "delivered", plans: [["plan", { summary: "greet", files: ["g.ts"] }]] });
  await run(store, "CNV-8", { workflow: "revise-merge-request", state: "failed" });
  await run(store, "LS-1", { project: "loose" });
  assert.deepEqual(await inFlight(store, definitions, self), [
    { ticket: "GRT-1", project: "greeter", title: "GRT-1 title", state: "delivered", summary: "greet", files: ["g.ts"] },
    { ticket: "CNV-8", project: "conveyor", title: "Queued", state: "queued", summary: "new", files: ["b.ts"] },
  ]);
});

test("inFlight keeps to 20 tickets and 30 files, and gives a ticket with no plan its body cut at 1,000 characters", async (t) => {
  const store = await journal(t);
  for (let n = 10; n < 35; n++) await run(store, `CNV-${n}`);
  const listed = await inFlight(store, definitions, self);
  assert.equal(listed.length, 20);
  assert.deepEqual(listed.map((i) => i.ticket), Array.from({ length: 20 }, (_, i) => `CNV-${34 - i}`));
  await run(store, "CNV-40", { plans: [["plan", { summary: "s", files: Array.from({ length: 35 }, (_, i) => `f${i}.ts`) }]] });
  await run(store, "CNV-41", { body: "x".repeat(1500) });
  const [body, planned] = await inFlight(store, definitions, self);
  assert.equal(planned!.files!.length, 30);
  assert.deepEqual(body, { ticket: "CNV-41", project: "conveyor", title: "CNV-41 title", state: "queued", body: "x".repeat(1000) });
});

test("a planner's link says why in one redacted line of at most 300 characters; WaitFor asks for ticket and why", async (t) => {
  const store = await journal(t);
  const token = `ghp_${"A".repeat(36)}`;
  await addLinks(store, definitions, "CNV-2", ["CNV-1"], "planner", `needs the schema\n  from ${token}\n${"y".repeat(400)}`);
  await addLinks(store, definitions, "CNV-3", ["CNV-1"], "cli");
  const [planner, cli] = await store.events(LINKS_RUN);
  assert.equal(planner!.payload.via, "planner");
  const why: string = planner!.payload.why;
  assert.ok(why.startsWith("needs the schema from [redacted GitHub token] y"));
  assert.equal(why.length, 300);
  assert.ok(!why.includes("\n") && !why.includes(token));
  assert.ok(!("why" in cli!.payload));
  const items = WaitFor.items as { required: string[]; additionalProperties: boolean };
  assert.deepEqual(items.required, ["ticket", "why"]);
  assert.equal(items.additionalProperties, false);
});
