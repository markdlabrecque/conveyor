// Intent: the task that added the Now page - "one entry per ticket" from GET
// /api/now with title, project, state, step, start, time in state, link and plan,
// question or stop reason; "in progress = from when Conveyor takes a ticket until
// its pull or merge request is merged or closed; stopped tickets stay until
// started again or closed; cancelled ones leave"; "an approved plan waiting for a
// slot counts as in line; paused or held runs sit on Conveyor's side"; "record
// ticket.closed for every project"; "tests cover every state and that every
// workflow step has a place". The runs are real engine runs against the played
// trackers; only the model is played.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { diagnose, loadDefinitions, Scheduler, StepError } from "@conveyor/kernel";
import { serveView, STATIONS, STEP_STATIONS, type Now, type NowTicket } from "@conveyor/web";
import { readFileSync } from "node:fs";
// @ts-expect-error The page's own script, served as it is.
import { chainOf, nowPage, status } from "../page/now.js";
import { join } from "node:path";
import { played } from "../../trackers/test/harness.ts";
import { PROJECT } from "../../trackers/test/gitlab-stand-in.ts";
import { BROKEN, box, FIXED, commitAll, configure, write, type Play } from "../../trackers/test/support.ts";

/** A change that fails the tests the repository already passes. */
const EMPTY = 'export const slug = () => "";\n';

const views: Awaited<ReturnType<typeof serveView>>[] = [];
// The gates' own `node --test` must fail like one, also while Conveyor's tests run it.
before(() => void delete process.env.NODE_TEST_CONTEXT);
after(() => views.forEach((v) => (v.server.closeAllConnections(), v.server.close())));

/** What the page reads of a played tracker's data folder, as `convey serve` answers it. */
async function reader(data: string) {
  const view = await serveView({ dataDir: data, gitlabUrl: "https://git.example.com/" });
  views.push(view);
  return async () => (await (await fetch(new URL("/api/now", view.url))).json()) as Now;
}

/** The pilot is a GitHub project in its definition; a GitLab run's ticket needs the project to be tracked on GitLab. */
const onGitLab = (made: { factory: string }) => {
  const file = join(made.factory, "factory/projects/pilot.ts");
  const from = 'tracker: { kind: "github", repository: "markdlabrecque/foundry-pilot" }';
  const text = readFileSync(file, "utf8");
  if (!text.includes(from)) throw new Error("the pilot's tracker line moved");
  write(made.factory, { "factory/projects/pilot.ts": text.replace(from, `tracker: { kind: "gitlab", repository: "${PROJECT}" }`) });
  commitAll(made.factory, "chore: track the pilot on GitLab");
};

async function start(play: Play = {}, kind: "github" | "gitlab" = "github", settings?: string) {
  const t = await played(kind, play, ["alice"], undefined, settings, undefined, kind === "gitlab" ? { repo: onGitLab } : {});
  const run = t.start();
  const read = await reader(t.made.data);
  /** The one ticket there is, or null when the page has none. */
  const ticket = async (): Promise<NowTicket | null> => {
    const { tickets } = await read();
    assert.ok(tickets.length <= 1, "a ticket shows once");
    return tickets[0] ?? null;
  };
  const approve = () => t.say("alice", `/convey approve ${t.plan()}`);
  const delivered = async () => {
    await run.tick();
    approve();
    await run.tick();
  };
  return { t, run, read, ticket, approve, delivered };
}

const place = (n: NowTicket | null) => n && [n.state, STATIONS[n.station]];

test("every step of every workflow has a place on the line", async () => {
  const { definitions } = await loadDefinitions(box().factory);
  const steps = Object.values(definitions.workflows).flatMap((flow) => Object.keys(flow.steps).map((step) => `${flow.id}: ${step}`));
  assert.ok(steps.length > 20);
  assert.deepEqual(steps.filter((s) => !(s.split(": ")[1]! in STEP_STATIONS)), []);
});

for (const kind of ["github", "gitlab"] as const) {
  test(`on ${kind}: a plan waits, then the change request, and a merge takes the ticket off`, async () => {
    const { t, run, read, ticket } = await start({}, kind);
    assert.deepEqual(await read(), { tickets: [], usual: [null, null, null, null, null, null, null], lastMerged: null });
    await run.tick();
    const [first] = await run.runs();
    const plan = (await ticket())!;
    const id = kind === "github" ? "GH-7" : "GL-7";
    assert.deepEqual(
      [plan.project, plan.ticket, plan.title, plan.state, STATIONS[plan.station], plan.step, plan.text, plan.runId, plan.startedAt],
      ["pilot", id, "Slugs keep extra spaces as dashes", "plan", "Your answer", "approve", "Trim the title and join words with one dash.", first!.runId, first!.createdAt]);
    // It became the person's when the plan was posted on the ticket, not when the gate opened.
    assert.equal(plan.since, (await run.events()).find((e) => e.type === "ticket.asked" && e.step === "approve")!.at);
    // The id is the one in the tracker comment, which POST /api/approve accepts.
    assert.deepEqual(plan.plan, { id: t.plan(), summary: "Trim the title and join words with one dash.", steps: ["Change slug()", "Add a test"], files: ["src/slug.js"], risks: [] });
    assert.equal(plan.issueUrl, kind === "github" ? "https://github.com/markdlabrecque/foundry-pilot/issues/7" : `https://git.example.com/${PROJECT}/-/issues/7`);
    assert.equal(plan.change, null);

    t.say("alice", `/convey approve ${t.plan()}`);
    await run.tick();
    const open = (await ticket())!;
    assert.deepEqual(place(open), ["pr", "Pull request"]);
    assert.equal(open.plan, undefined);
    assert.equal(open.change?.number, String(t.change()));
    assert.equal(open.since, (await run.runs())[0]!.finishedAt);

    t.finish("merged");
    await run.tick();
    const after = await read();
    assert.deepEqual(after.tickets, []);
    assert.deepEqual([after.lastMerged?.project, after.lastMerged?.ticket], ["pilot", id]);
    // The one finished run went through every station.
    assert.deepEqual(after.usual.map((ms) => ms !== null), [true, true, true, true, true, true, true]);
  });
}

/** Waits until the first run has `count` approve gates, the newest unanswered, and gives that one. */
async function approveGate(run: Awaited<ReturnType<typeof start>>["run"], count: number) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const runId = (await run.runs())[0]!.runId;
    const gates = (await run.engine.store.gates(runId)).filter((g) => g.step === "approve");
    if (gates.length === count && gates.at(-1)!.answeredAt === null && (await run.runs())[0]!.state === "waiting") return gates.at(-1)!;
    assert.ok(Date.now() < deadline, "no plan waited");
    await new Promise((done) => setTimeout(done, 20));
  }
}

const asked = async (run: Awaited<ReturnType<typeof start>>["run"]) =>
  (await run.events()).filter((e) => e.type === "ticket.asked" && e.step === "approve");

test("a plan stays at Plan until it is on its ticket", async () => {
  const { run, ticket } = await start();
  await run.poll();
  const gate = await approveGate(run, 1);
  assert.deepEqual(await asked(run), []);
  const waiting = (await ticket())!;
  assert.deepEqual([...place(waiting)!, waiting.step, waiting.plan, waiting.text, waiting.since], ["planning", "Plan", "approve", undefined, null, gate.openedAt]);

  await run.tick();
  const posted = (await ticket())!;
  assert.deepEqual(place(posted), ["plan", "Your answer"]);
  assert.ok(posted.plan);
  assert.equal(posted.since, (await asked(run))[0]!.at);
});

test("a second plan after a rejection waits for its own posting", async () => {
  const { t, run, ticket } = await start();
  await run.tick();
  t.say("alice", "/convey reject one");
  await run.poll();
  await approveGate(run, 2);
  assert.equal((await asked(run)).length, 1);
  const waiting = (await ticket())!;
  assert.deepEqual([...place(waiting)!, waiting.plan], ["planning", "Plan", undefined]);

  await run.tick();
  const posted = (await ticket())!;
  assert.deepEqual(place(posted), ["plan", "Your answer"]);
  assert.ok(posted.plan);
  assert.equal(posted.since, (await asked(run))[1]!.at);
});

test("a run no poll follows shows its plan at once", async () => {
  const { t, run, read } = await start();
  await run.tick();
  const loaded = await loadDefinitions(t.made.factory);
  const made = (await run.engine.manifest((await run.runs())[0]!.runId)).ticket;
  await run.engine.cancel((await run.runs())[0]!.runId);
  const runId = await run.engine.createRun({ loaded, root: t.made.factory, project: "pilot", ticket: { ...made, id: "LOCAL-1" } });
  await new Scheduler(run.engine, {}).drain([runId]);
  assert.ok((await run.engine.store.gates(runId)).some((g) => g.step === "approve" && g.answeredAt === null));
  assert.ok(!(await run.engine.store.events(runId)).some((e) => e.type === "ticket.asked"));
  const n = (await read()).tickets.find((x) => x.ticket === "LOCAL-1")!;
  assert.deepEqual([n.state, STATIONS[n.station], n.runId, n.forge], ["plan", "Your answer", runId, null]);
  assert.ok(n.plan);
});

test("a change request closed unmerged takes the ticket off and is not the last merged", async () => {
  const { t, run, read, delivered } = await start();
  await delivered();
  t.finish("closed");
  await run.tick();
  assert.deepEqual([(await read()).tickets, (await read()).lastMerged], [[], null]);
});

test("each step shows where it is while its agent works, and a revision keeps the ticket's start", async () => {
  const seen: { [agent: string]: unknown[] } = {};
  let ticket: Awaited<ReturnType<typeof start>>["ticket"];
  const made = await start({
    // The first change fails a test it adds, so the fixer has a round, and takes the test away.
    alsoWrites: [{ "test/fails.test.js": 'import { test } from "node:test";\ntest("fails", () => { throw new Error("no"); });\n' }, { "test/fails.test.js": null }],
    before: async (agent) => {
      const n = (await ticket())!;
      (seen[agent] ??= []).push(n.state, STATIONS[n.station], n.step, n.revision);
    },
  });
  ticket = made.ticket;
  await made.delivered();
  assert.deepEqual(seen.planner, ["planning", "Plan", "plan", null]);
  assert.deepEqual(seen.implementer, ["building", "Build", "implement", null]);
  assert.deepEqual(seen.fixer!.slice(0, 4), ["checking", "Check", "fix", null]);
  assert.deepEqual(seen.reviewer, ["reviewing", "Review", "review", null]);
  const before = (await ticket())!;
  delete seen.reviewer;

  made.t.say("alice", "/convey revise Treat underscores as separators too.");
  await made.run.tick();
  assert.deepEqual(seen.reviser, ["building", "Build", "revise", 1]);
  const after = (await ticket())!;
  assert.deepEqual([after.state, after.startedAt, after.change?.number], ["pr", before.startedAt, before.change?.number]);
  assert.ok(after.since > before.since);
});

test("a question waits for a person, and its answer puts the ticket in line at Plan", async () => {
  const { run, ticket } = await start({ needsInput: "Should tabs count as spaces?" });
  await run.tick();
  const asked = (await ticket())!;
  assert.deepEqual([...place(asked)!, asked.step, asked.text], ["question", "Your answer", "clarify", "Should tabs count as spaces?"]);
  const [first] = await run.runs();
  await run.engine.answerGate(first!.runId, "clarify", "answer", "Yes");
  assert.deepEqual(place(await ticket()), ["line", "Plan"]);
});

test("an approved plan that waits for a slot is in line, not a person's", async () => {
  const { run, ticket } = await start();
  await run.tick();
  const [first] = await run.runs();
  // Answered and not driven: the engine still calls the run waiting.
  await run.engine.answerGate(first!.runId, "approve", "approve", "");
  assert.equal((await run.runs())[0]!.state, "waiting");
  const n = (await ticket())!;
  assert.deepEqual(place(n), ["approved", "Build"]);
  assert.equal(n.since, (await run.engine.store.gates(first!.runId))[0]!.answeredAt);
});

test("a protected file the plan did not list is a person's", async () => {
  const { ticket, delivered } = await start({ alsoWrites: [{ "docs/note.md": "A note.\n" }] }, "github", 'rules: { protectedPaths: ["docs/**"] },');
  await delivered();
  const n = (await ticket())!;
  assert.deepEqual([...place(n)!, n.step], ["protected", "Your answer", "protect"]);
  assert.match(n.text!, /docs\/note\.md/);
});

test("a new ticket is in line, and the daily cap holds it there", async () => {
  const { t, run, ticket } = await start();
  await run.tick();
  const loaded = await loadDefinitions(t.made.factory);
  const made = (await run.engine.manifest((await run.runs())[0]!.runId)).ticket;
  await run.engine.cancel((await run.runs())[0]!.runId);
  const runId = await run.engine.createRun({ loaded, root: t.made.factory, project: "pilot", ticket: made });
  assert.deepEqual(place(await ticket()), ["line", "In line"]);
  await new Scheduler(run.engine, { dailyCapUsd: 0 }).drain([runId]);
  const held = (await ticket())!;
  assert.deepEqual([...place(held)!, held.runId, held.resumeAt], ["held", "In line", runId, null]);
  assert.match(held.text!, /^daily cap \$0 reached/);
  assert.equal(held.heldBy, "cap");
  assert.equal(status(held), "Held by the daily cap");
});

test("a usage limit pauses the ticket on Conveyor's side, with the time it goes on", async () => {
  const resumeAt = Date.now() + 3_600_000;
  const t = await played("github", {
    before: (agent) => {
      if (agent === "implementer") throw new StepError("You've hit your 5-hour limit", "limit", { resumeAt });
    },
  });
  const run = t.start();
  const read = await reader(t.made.data);
  await run.tick();
  t.say("alice", `/convey approve ${t.plan()}`);
  await run.poll();
  const deadline = Date.now() + 30_000;
  while ((await run.runs())[0]!.state !== "parked") {
    assert.ok(Date.now() < deadline, "never parked");
    await new Promise((done) => setTimeout(done, 20));
  }
  const [n] = (await read()).tickets;
  assert.deepEqual([n!.state, STATIONS[n!.station], n!.step, n!.resumeAt], ["paused", "Build", "implement", resumeAt]);
});

describe("a stopped ticket", () => {
  const rejected = async () => {
    const made = await start();
    for (const reason of ["one", "two", "three"]) {
      await made.run.tick();
      made.t.say("alice", `/convey reject ${reason}`);
    }
    await made.run.tick();
    assert.equal((await made.run.runs())[0]!.state, "needs_person");
    return made;
  };

  test("stays with its reason until its issue is closed, in a project with no stage labels", async () => {
    const { t, run, ticket } = await rejected();
    const n = (await ticket())!;
    assert.deepEqual(place(n), ["stop", "Your answer"]);
    assert.ok(n.text && n.text === (await run.runs())[0]!.reason!.split("\n")[0]);
    assert.equal(n.since, (await run.runs())[0]!.finishedAt);
    // Intent: CNV-158 - the card carries what happened and a possible fix, as the ticket comment words them.
    assert.ok(n.diagnosis && n.diagnosis.what.length > 0 && n.diagnosis.fix.length > 0);
    assert.deepEqual(n.diagnosis, diagnose(await run.events()));
    t.issue.state = "closed";
    await run.tick();
    await run.tick();
    assert.equal(await ticket(), null);
    assert.equal((await run.events()).filter((e) => e.type === "ticket.closed").length, 1);
  });

  test("shows once when it is started again, counting from the new run", async () => {
    const { t, run, ticket } = await rejected();
    t.issue.labels.splice(0, t.issue.labels.length, "conveyor:ready");
    await run.tick();
    await run.tick();
    const [, second] = (await run.runs()).sort((a, b) => a.createdAt - b.createdAt);
    const n = (await ticket())!;
    assert.deepEqual([n.state, n.runId, n.startedAt], ["plan", second!.runId, second!.createdAt]);
  });
});

test("a failed run's ticket is stopped, with what happened and a possible fix", async () => {
  const t = await played("github", { before: (agent) => { if (agent === "implementer") throw new StepError("the login has expired", "refused"); } });
  const run = t.start();
  const read = await reader(t.made.data);
  await run.tick();
  t.say("alice", `/convey approve ${t.plan()}`);
  await run.tick();
  assert.equal((await run.runs())[0]!.state, "failed");
  const [n] = (await read()).tickets;
  assert.equal(n!.state, "stop");
  assert.ok(n!.diagnosis && n!.diagnosis.what.length > 0 && n!.diagnosis.fix.length > 0);
  assert.deepEqual(n!.diagnosis, diagnose(await run.events()));
});

test("a cancelled ticket leaves", async () => {
  const { t, run, ticket } = await start();
  await run.tick();
  t.say("alice", "/convey cancel");
  await run.tick();
  assert.equal((await run.runs())[0]!.state, "cancelled");
  assert.equal(await ticket(), null);
});

test("failed checks are a person's until a newer commit of theirs", async () => {
  const { t, run, ticket, delivered } = await start();
  await delivered();
  t.hosted.failChecks(t.head(), [{ name: "ci / unit", log: "boom" }]);
  await run.tick();
  assert.deepEqual(place(await ticket()), ["checks", "Pull request"]);
  t.pushAs(t.branch, { "NOTES.md": "Fixed by hand.\n" }, "fix: by hand");
  await run.tick();
  assert.deepEqual(place(await ticket()), ["pr", "Pull request"]);
});

test("a conflict is a person's until a revision clears it", async () => {
  const { t, run, ticket, delivered } = await start();
  await delivered();
  t.pushAs("main", { "src/slug.js": "export const slug = (title) => title.toUpperCase();\n" }, "feat: shout");
  await run.tick();
  assert.deepEqual(place(await ticket()), ["conflict", "Pull request"]);
  t.say("alice", "/convey revise");
  await run.tick();
  assert.deepEqual(place(await ticket()), ["pr", "Pull request"]);
});

test("a revision that stops leaves the ticket stopped, still linked to its change request", async () => {
  const { t, run, ticket, delivered } = await start({ revises: [EMPTY], writes: [FIXED, EMPTY] });
  await delivered();
  t.say("alice", "/convey revise Break it.");
  await run.tick();
  const revision = (await run.runs()).find((r) => r.workflow.startsWith("revise-"))!;
  assert.equal(revision.state, "needs_person");
  const n = (await ticket())!;
  assert.deepEqual([n.state, n.runId, n.change?.number], ["stop", revision.runId, String(t.change())]);
  // The revision's own diagnosis, not the delivered run's.
  assert.ok(n.diagnosis && n.diagnosis.what.length > 0 && n.diagnosis.fix.length > 0);
  assert.deepEqual(n.diagnosis, diagnose(await run.engine.store.events(revision.runId)));
});

// Intent: CNV-114 - "Each card shows what it waits for and how many tickets wait on it";
// the Plans page shows neither.
type Fake = { tag: string; attributes: { [name: string]: string }; children: (Fake | string)[]; text: string | null; textContent: string; on: { [type: string]: ((e: object) => void)[] } };
const fake = (tag: string): Fake => {
  const node = {
    tag, attributes: {} as { [name: string]: string }, children: [] as (Fake | string)[], text: null as string | null,
    setAttribute(name: string, value: string) { node.attributes[name] = value; },
    append(...more: (Fake | string)[]) { node.children.push(...more); },
    on: {} as { [type: string]: ((e: object) => void)[] },
    addEventListener(type: string, fn: (e: object) => void) { (node.on[type] ??= []).push(fn); },
    classList: {
      toggle(cls: string, on: boolean) {
        const set = new Set((node.attributes.class ?? "").split(" ").filter(Boolean));
        if (on) set.add(cls); else set.delete(cls);
        node.attributes.class = [...set].join(" ");
      },
    },
    style: { setProperty() {} },
    get textContent(): string { return node.text ?? node.children.map((c) => (typeof c === "string" ? c : c.textContent)).join(""); },
    set textContent(words: string) { node.text = words; node.children = []; },
  };
  return node;
};
const all = (nodes: Fake[]): Fake[] => nodes.flatMap((n) => [n, ...all(n.children.filter((c): c is Fake => typeof c !== "string"))]);
const withClass = (nodes: Fake[], cls: string) => all(nodes).filter((n) => n.attributes.class?.split(" ").includes(cls));
async function drawn(draw: (page: Record<string, (...a: unknown[]) => Fake[]>) => Fake[]) {
  (globalThis as { document?: unknown }).document = { createElement: fake };
  try {
    // @ts-expect-error The page's own script, served as it is.
    return draw(await import("../page/now.js"));
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
}
const AFTER = [{ project: "pilot", ticket: "CNV-76", state: "building" }, { project: "pilot", ticket: "CNV-80", state: "stopped" }];
const card = (ticket: string, more: object) => ({
  project: "pilot", ticket, title: ticket, state: "blocked", station: 0, step: null, revision: null, since: Date.now(), runId: `r-${ticket}`,
  forge: "github", issueUrl: null, change: null, after: [], holds: 0, ...more,
});

test("a Now card shows the tickets it waits for as chips, and how many wait on it", async () => {
  const nodes = await drawn((page) => page.nowPage!({ tickets: [card("CNV-90", { after: AFTER, holds: 3 }), card("CNV-91", { state: "building", station: 3, holds: 1 })], usual: [], lastMerged: null }));
  const heads = withClass(nodes, "after").map((a) => (a.children[0] as Fake).textContent);
  assert.deepEqual(heads, ["After"]);
  assert.deepEqual(withClass(nodes, "chip").map((c) => c.textContent), ["CNV-76 · building", "CNV-80 · stopped"]);
  assert.deepEqual(withClass(nodes, "dot").map((d) => d.attributes.class), ["dot working", "dot stop"]);
  assert.deepEqual(withClass(nodes, "holds").map((n) => n.textContent), ["3 tickets wait on this", "1 ticket waits on this"]);
});

test("the Plans page shows no chips and no count", async () => {
  const plan = { id: "abc0123456", summary: "Do it.", steps: ["One"], files: ["a.js"], risks: [] };
  const nodes = await drawn((page) => page.plansPage!({ tickets: [card("CNV-92", { state: "plan", station: 2, plan, after: AFTER, holds: 3 })] }));
  assert.ok(withClass(nodes, "token").length === 1);
  for (const cls of ["after", "chip", "holds"]) assert.deepEqual(withClass(nodes, cls), []);
  assert.doesNotMatch(nodes.map((n) => n.textContent).join(" "), /wait on this|waits on this/);
});

// Intent: CNV-115 - "Pointing at, focusing or tapping a ticket lights up its whole chain."
const fire = (node: Fake, type: string, event: object = {}) => node.on[type]?.forEach((fn) => fn(event));
test("a chain lights up on hover, focus or click, survives a redraw and clears on leave", () => {
  const key = (t: string) => `pilot-${t}`;
  const link = (t: string) => [{ project: "pilot", ticket: t, state: "waiting" }];
  const tickets = [card("A", { holds: 1 }), card("B", { after: link("A"), holds: 1 }), card("C", { after: link("B") }), card("D", {}), card("E", { holds: 1 })];
  let onPage = false;
  const draw = () => {
    (globalThis as { document?: unknown }).document = { createElement: fake, querySelector: () => (onPage ? {} : null) };
    try {
      const nodes = nowPage({ tickets, usual: [], lastMerged: null }) as Fake[];
      return Object.fromEntries(withClass(nodes, "token").map((n) => [n.attributes["data-key"]!.replace("pilot-", ""), n]));
    } finally {
      delete (globalThis as { document?: unknown }).document;
    }
  };
  const marks = (cards: Record<string, Fake>) => Object.fromEntries(Object.entries(cards).map(([k, n]) => [k, ["lit", "dim"].filter((c) => n.attributes.class!.split(" ").includes(c)).join("")]));
  const shown = { A: "lit", B: "lit", C: "lit", D: "dim", E: "dim" };
  const none = { A: "", B: "", C: "", D: "", E: "" };

  let cards = draw();
  assert.deepEqual(Object.fromEntries(Object.entries(cards).map(([k, n]) => [k, n.attributes.tabindex ?? null])), { A: "0", B: "0", C: "0", D: null, E: "0" });
  assert.equal(cards.B!.attributes.id, "k-pilot-B");
  fire(cards.B!, "mouseenter");
  assert.deepEqual(marks(cards), shown);
  onPage = true;
  cards = draw();
  assert.deepEqual(marks(cards), shown, "a redraw keeps the chain lit");
  fire(cards.B!, "mouseleave");
  assert.deepEqual(marks(cards), none);
  assert.deepEqual(marks(draw()), none, "a redraw after leaving lights nothing");

  fire(cards.B!, "mouseenter");
  onPage = false;
  assert.deepEqual(marks(draw()), none, "coming back from another page lights nothing");
  onPage = true;

  cards = draw();
  fire(cards.C!, "focusin");
  assert.deepEqual(marks(cards), shown);
  fire(cards.C!, "focusout", { relatedTarget: null });
  assert.deepEqual(marks(cards), none);
  fire(cards.A!, "click");
  assert.deepEqual(marks(cards), shown);
  fire(cards.A!, "mouseleave");
  assert.deepEqual(marks(cards), none);

  assert.deepEqual([...(chainOf(tickets, key("C")) as Set<string>)].sort(), [key("A"), key("B"), key("C")]);
  assert.deepEqual([...(chainOf(tickets, key("D")) as Set<string>)], [key("D")]);
});

// Intent: CNV-158 - a stopped card shows both parts in full; other cards look as before.
test("a stopped card shows what happened and a possible fix in full; other cards and a stopped one without a diagnosis show none", async () => {
  const long = `${"A long line that wraps on a narrow card rather than being cut. ".repeat(2)}End.`;
  const diagnosis = { what: [long, "The first failing test, in verify: slug keeps accents."], fix: ["Run `convey retry r-1`.", "Say more in the ticket."] };
  const nodes = await drawn((page) => page.nowPage!({ tickets: [
    card("CNV-93", { state: "stop", station: 3, diagnosis }),
    card("CNV-94", { state: "building", station: 3, diagnosis }),
    card("CNV-95", { state: "stop", station: 3, diagnosis: null }),
  ], usual: [], lastMerged: null }));
  const blocks = withClass(nodes, "diagnosis");
  assert.equal(blocks.length, 1);
  assert.equal(withClass(nodes, "token").find((c) => all([c]).includes(blocks[0]!))!.attributes["data-key"], "pilot-CNV-93");
  assert.deepEqual(withClass(blocks, "heading").map((h) => h.textContent), ["What happened", "Possible fix"]);
  assert.deepEqual(all(blocks).filter((n) => n.tag === "li").map((n) => n.textContent),
    [long, "The first failing test, in verify: slug keeps accents.", "Run convey retry r-1.", "Say more in the ticket."]);
  assert.deepEqual(all(blocks).filter((n) => n.tag === "code").map((n) => n.textContent), ["convey retry r-1"]);
});
