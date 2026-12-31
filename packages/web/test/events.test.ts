// Intent: CNV-70 - "Show the Event Log as a timeline of each day": every run reachable under the local day it started,
// a run's coloured spans adding up to its whole length, and the chosen day, project and open ticket surviving a redraw.
// The days are worked out in New York's time zone, whose clocks change, whatever zone the tests run in.
process.env.TZ = "America/New_York";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { diagnose, stats } from "@conveyor/kernel";
import { eventsCache, runList, serveView, spans, type Span } from "@conveyor/web";
import { library } from "../../kernel/test/stand-ins.ts";
import { commitAll, sandbox, steppingClock, write } from "../../kernel/test/support.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error The page's own script, served as it is.
import { cutAtMidnight, dayKey, eventsPage, groupDays, localMidnightAfter, reason } from "../page/events.js";
// @ts-expect-error The page's own script, served as it is.
import { diagnosisBlock } from "../page/diagnosis.js";

const HOUR = 3_600_000;
const ev = (type: string, at: number) => ({ type, at }) as { type: any; at: number };

/** Spans that touch, are never empty, never repeat a kind, and cover the run from start to end. */
function covers(got: Span[], from: number, to: number) {
  assert.equal(got[0]!.from, from);
  assert.equal(got.at(-1)!.to, to);
  got.forEach((s, i) => {
    assert.ok(s.to > s.from, `span ${i} is empty`);
    if (i) assert.equal(s.from, got[i - 1]!.to, `span ${i} does not touch`);
    if (i) assert.notEqual(s.kind, got[i - 1]!.kind, `span ${i} repeats its kind`);
  });
}
const shape = (got: Span[]) => got.map((s) => [s.kind, s.from, s.to]);

test("a plain run works from its start to its end, and an event after the end counts as at the end", () => {
  const got = spans({ createdAt: 0, finishedAt: 100 }, [ev("run.manifest", 0), ev("run.started", 10), ev("step.started", 12), ev("run.finished", 105)], 999);
  assert.deepEqual(shape(got), [["idle", 0, 10], ["work", 10, 100]]);
  covers(got, 0, 100);
});

test("a run that waits, is answered and stays queued waits only until the answer", () => {
  const got = spans({ createdAt: 0, finishedAt: 100 },
    [ev("run.started", 10), ev("run.waiting", 20), ev("gate.answered", 50), ev("run.resumed", 80), ev("run.finished", 100)], 999);
  assert.deepEqual(shape(got), [["idle", 0, 10], ["work", 10, 20], ["wait", 20, 50], ["idle", 50, 80], ["work", 80, 100]]);
  covers(got, 0, 100);
});

test("an expired question ends the wait, and an answer while not waiting changes nothing", () => {
  const got = spans({ createdAt: 0, finishedAt: 90 },
    [ev("run.started", 10), ev("gate.answered", 15), ev("run.waiting", 20), ev("gate.expired", 60), ev("run.resumed", 70), ev("run.finished", 90)], 999);
  assert.deepEqual(shape(got), [["idle", 0, 10], ["work", 10, 20], ["wait", 20, 60], ["idle", 60, 70], ["work", 70, 90]]);
  covers(got, 0, 90);
});

test("a parked run is idle until it resumes", () => {
  const got = spans({ createdAt: 0, finishedAt: 90 }, [ev("run.started", 10), ev("run.parked", 30), ev("run.resumed", 60), ev("run.finished", 90)], 999);
  assert.deepEqual(shape(got), [["idle", 0, 10], ["work", 10, 30], ["idle", 30, 60], ["work", 60, 90]]);
  covers(got, 0, 90);
});

test("a run retried after it finished is idle between its two ends, and an unfinished run ends now", () => {
  const events = [ev("run.started", 10), ev("run.finished", 50), ev("run.retried", 70), ev("run.resumed", 80)];
  const retried = spans({ createdAt: 0, finishedAt: 120 }, [...events, ev("run.finished", 120)], 999);
  assert.deepEqual(shape(retried), [["idle", 0, 10], ["work", 10, 50], ["idle", 50, 80], ["work", 80, 120]]);
  covers(retried, 0, 120);
  const running = spans({ createdAt: 0, finishedAt: null }, events, 140);
  assert.deepEqual(shape(running).at(-1), ["work", 80, 140]);
  covers(running, 0, 140);
});

test("a run retried after it was cached shows its new end", async () => {
  const row = { runId: "r1", project: "p", workflow: "w", definitions: null, ticket: "T-1", priority: 1, state: "failed" as const, reason: "x", createdAt: 0, finishedAt: 50 };
  const events = [{ ...ev("run.manifest", 0), payload: { manifest: { ticket: { title: "Fix it" } } } }, ev("run.started", 10),
    { ...ev("run.finished", 50), payload: { state: "failed", reason: "x" } }];
  const store = { runs: async () => [{ ...row }], events: async () => events as any, steps: async () => [{ costUsd: 0.25 }, { costUsd: 0.5 }] as any };
  const cache = eventsCache();
  const first = await runList(store, cache, 1000);
  assert.deepEqual([first[0]!.title, first[0]!.costUsd, shape(first[0]!.spans)], ["Fix it", 0.75, [["idle", 0, 10], ["work", 10, 50]]]);
  events.push(ev("run.retried", 60), ev("run.resumed", 70), ev("run.finished", 90));
  store.runs = async () => [{ ...row, state: "delivered" as any, finishedAt: 90 }];
  const second = (await runList(store, cache, 1000))[0]!;
  assert.equal(second.state, "delivered");
  assert.deepEqual(shape(second.spans), [["idle", 0, 10], ["work", 10, 50], ["idle", 50, 70], ["work", 70, 90]]);
});

// Intent: CNV-158 - a failed or needs-person run carries what happened and a possible fix, also once it is cached.
test("a failed and a needs-person run carry their diagnosis through the cache; delivered and running runs carry none", async () => {
  const row = { project: "p", workflow: "w", definitions: null, ticket: "T-1", priority: 1, reason: null as string | null, createdAt: 0, finishedAt: 50 as number | null };
  const rows = [
    { ...row, runId: "failed", state: "failed" as const, reason: "engine error: the disk is full" },
    { ...row, runId: "person", state: "needs_person" as const, reason: "no approval after 3 rounds" },
    { ...row, runId: "done", state: "delivered" as const },
    { ...row, runId: "going", state: "running" as const, finishedAt: null },
  ];
  const eventsOf = (r: (typeof rows)[number]) => [
    { seq: 1, runId: r.runId, step: null, type: "run.manifest", at: 0, payload: { manifest: { ticket: { title: "Fix it" } } } },
    { seq: 2, runId: r.runId, step: null, type: "run.started", at: 10, payload: {} },
    ...(r.finishedAt === null ? [] : [{ seq: 3, runId: r.runId, step: null, type: "run.finished", at: 50, payload: { state: r.state, reason: r.reason } }]),
  ] as any[];
  let reads = 0;
  const store = { runs: async () => rows, events: async (id: string) => (reads++, eventsOf(rows.find((r) => r.runId === id)!)), steps: async () => [] as any };
  const cache = eventsCache();
  const first = new Map((await runList(store, cache, 1000)).map((r) => [r.runId, r]));
  for (const id of ["failed", "person"]) {
    const d = first.get(id)!.diagnosis!;
    assert.ok(d.what.length > 0 && d.fix.length > 0, id);
    assert.deepEqual(d, diagnose(eventsOf(rows.find((r) => r.runId === id)!)));
  }
  assert.deepEqual([first.get("done")!.diagnosis, first.get("going")!.diagnosis], [null, null]);
  reads = 0;
  const second = new Map((await runList(store, cache, 1000)).map((r) => [r.runId, r]));
  assert.equal(reads, 1, "only the running run is read again");
  for (const id of ["failed", "person", "done"]) assert.deepEqual(second.get(id)!.diagnosis, first.get(id)!.diagnosis);
});

// Intent: CNV-157 - a finished run's cost includes its diagnosis call, which is no step.
test("a finished run's cost includes the usage of its run.diagnosed call", async () => {
  const { SqliteJournal } = await import("@conveyor/kernel");
  const store = new SqliteJournal(join(sandbox().data, "costs.sqlite"));
  const manifest = { project: "p", workflow: "w", definitions: { commit: "abc" }, ticket: { id: "T-1", priority: 1, title: "Fix it" } };
  await store.append("r1", { type: "run.manifest", payload: { manifest } });
  await store.append("r1", { type: "run.started" });
  await store.append("r1", { type: "run.diagnosed", payload: { what: ["x"], fix: ["y"], model: "m", usage: { inputTokens: 300, outputTokens: 40, costUsd: 0.003, turns: 1 } } });
  await store.append("r1", { type: "run.finished", payload: { state: "failed", reason: "x" } });
  const [run] = await runList(store, eventsCache(), Date.now());
  assert.equal(run!.costUsd, 0.003);
  await store.close();
});

let box: ReturnType<typeof sandbox>;
let view: Awaited<ReturnType<typeof serveView>>;
let runId: string;
before(async () => {
  box = sandbox();
  // The agents' workflow, whose stand-in model states what its steps cost.
  const path = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, { "factory/projects/greeter.ts": readFileSync(path, "utf8").replace(/workflow: "[\w-]+",\n  labels/, 'workflow: "agent-change",\n  labels') });
  commitAll(box.factory, "feat: use agents for greeter");
  const run = library(box, { now: steppingClock() });
  runId = await run.create("greeter", { id: "GR-7", title: "Greet by name" });
  await run.engine.drive(runId);
  await run.store.close();
  view = await serveView({ dataDir: box.data, factory: box.factory });
});
after(() => {
  view.server.closeAllConnections();
  view.server.close();
});

test("/api/runs gives each run's title, spans and cost beside its old fields, and the cost is convey stats'", async () => {
  const runs = await (await fetch(new URL("/api/runs", view.url))).json() as any[];
  const run = runs.find((r) => r.runId === runId);
  for (const field of ["runId", "ticket", "project", "workflow", "state", "reason", "definitions", "createdAt", "finishedAt", "current"]) assert.ok(field in run, field);
  assert.equal(run.title, "Greet by name");
  assert.notEqual(run.finishedAt, null);
  covers(run.spans, run.createdAt, run.finishedAt);
  assert.ok(run.spans.some((s: Span) => s.kind === "work"));
  const { SqliteJournal } = await import("@conveyor/kernel");
  const store = new SqliteJournal(`${box.data}/journal.sqlite`, Date.now, { readOnly: true });
  const counted = (await stats(store, ["workflow"], { run: runId })).runs[0]!.metrics.costUsd;
  assert.ok(run.costUsd > 0);
  assert.equal(run.costUsd, counted);
  const printed = box.cli(["stats", "--run", runId]);
  assert.match(printed.out, new RegExp(`costUsd\\s+\\$${run.costUsd.toFixed(4).replace(".", "\\.")}`));
  await store.close();
});

test("runs fall on the local day they started; a run past midnight is cut there and marked; a day the clocks change is right", () => {
  const at = (...parts: number[]) => new Date(2026, ...(parts as [number])).getTime();
  assert.notEqual(new Date(2026, 2, 7).getTimezoneOffset(), new Date(2026, 2, 9).getTimezoneOffset(), "the time zone took effect");
  const late = { createdAt: at(11, 20, 23, 59), finishedAt: at(11, 21, 1, 30) }, early = { createdAt: at(11, 21, 0, 1), finishedAt: at(11, 21, 0, 30) };
  assert.deepEqual(groupDays([early, late]).map((d: any) => [d.key, d.runs.length]), [["2026-12-20", 1], ["2026-12-21", 1]]);
  assert.deepEqual(cutAtMidnight(late, 0), { end: at(11, 21), past: true });
  assert.deepEqual(cutAtMidnight(early, 0), { end: early.finishedAt, past: false });
  assert.deepEqual(cutAtMidnight({ createdAt: at(11, 21, 22), finishedAt: null }, at(11, 22, 2)), { end: at(11, 22), past: true });
  // The spring day lasts 23 hours and the autumn one 25.
  assert.equal(localMidnightAfter(at(2, 8, 12)) - at(2, 8), 23 * HOUR);
  assert.equal(localMidnightAfter(at(10, 1, 12)) - at(10, 1), 25 * HOUR);
  assert.equal(dayKey(at(2, 8, 23, 59)), "2026-03-08");
  assert.equal(dayKey(localMidnightAfter(at(2, 8, 1))), "2026-03-09");
});

test("a reason's code, bold and list items are told apart, as text", () => {
  assert.deepEqual(reason("Verify failed - **Tests** broke in `a.js` - Lint <b>x</b>"), [
    { tag: "p", parts: [{ tag: null, text: "Verify failed" }] },
    { tag: "li", parts: [{ tag: "b", text: "Tests" }, { tag: null, text: " broke in " }, { tag: "code", text: "a.js" }] },
    { tag: "li", parts: [{ tag: null, text: "Lint <b>x</b>" }] },
  ]);
});

// A small DOM: enough for the page to draw, with its attributes, sizes and handlers kept for the test.
type Node = { tag: string; attrs: { [k: string]: string }; sizes: { [k: string]: string }; on: { [k: string]: () => void }; children: (Node | string)[]; value?: string };
const node = (tag: string): Node => {
  const made: any = {
    tag, attrs: {}, sizes: {}, on: {}, children: [],
    setAttribute: (k: string, v: unknown) => { made.attrs[k] = String(v); },
    addEventListener: (k: string, f: () => void) => { made.on[k] = f; },
    append: (...c: (Node | string)[]) => made.children.push(...c),
    set textContent(words: string) { made.children = [String(words)]; },
    replaceChildren: (...c: (Node | string)[]) => { made.children = c; },
    style: { setProperty: (k: string, v: string) => { made.sizes[k] = v; } },
  };
  return made;
};
const all = (n: Node | string): Node[] => (typeof n === "string" ? [] : [n, ...n.children.flatMap(all)]);
const text = (n: Node | string): string => (typeof n === "string" ? n : n.children.map(text).join(" "));
const draw = (runs: object[]) => {
  Object.assign(globalThis, { document: { createElement: node, getElementById: () => null } });
  try {
    const page = eventsPage(runs) as Node[];
    return { page, nodes: page.flatMap(all), text: page.map(text).join(" ") };
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
};
const click = (n: Node) => {
  Object.assign(globalThis, { document: { createElement: node, getElementById: () => null } });
  try { n.on.click!(); } finally { delete (globalThis as { document?: unknown }).document; }
};

const day = (d: number, h: number) => new Date(2026, 11, d, h).getTime();
const made = (id: string, ticket: string, project: string, start: number, extra: object = {}) => ({
  runId: id, ticket, project, title: `Title of ${ticket}`, workflow: "fix-and-test", definitions: "0123456789abcdef", priority: 1, current: null,
  state: "delivered", reason: null, createdAt: start, finishedAt: start + HOUR, costUsd: 0.5,
  spans: [{ kind: "idle", from: start, to: start + 60_000 }, { kind: "work", from: start + 60_000, to: start + HOUR }], ...extra,
});

test("with no runs the page says how to start one", () => {
  assert.match(draw([]).text, /No runs yet\. Start one with convey run\./);
});

test("the page draws runs as sized bars, opens a ticket's runs with their reasons and links, and keeps its choices through a redraw", () => {
  const runs = [
    made("run-1", "GR-1", "greeter", day(20, 9), { state: "failed", reason: "Verify failed - **Tests** broke in `slug.js`" }),
    made("run-2", "GR-1", "greeter", day(20, 12)),
    made("run-3", "HB-1", "handbook", day(20, 10), { title: null }),
    made("run-4", "GR-2", "greeter", day(21, 9)),
  ];
  let shown = draw(runs);
  assert.equal(shown.nodes.filter((n) => "style" in n.attrs).length, 0, "no element is given a style attribute");
  assert.ok(shown.nodes.some((n) => n.attrs.class?.startsWith("ev-run") && n.sizes.left && n.sizes.width));
  assert.equal(shown.nodes.find((n) => n.attrs["aria-pressed"] === "true")!.attrs.id, "ev-day-2026-12-21", "the newest day is chosen");

  const look = () => (shown = { ...shown, nodes: shown.page.flatMap(all), text: shown.page.map(text).join(" ") });
  click(shown.nodes.find((n) => n.attrs.id === "ev-day-2026-12-20")!);
  const select = look().nodes.find((n) => n.attrs.id === "ev-project")!;
  select.value = "greeter";
  click({ ...select, on: { click: select.on.change! } });
  click(look().nodes.find((n) => n.attrs.id === "ev-lane-greeter_GR-1")!);
  look();
  assert.match(shown.text, /Verify failed/);
  assert.ok(shown.nodes.some((n) => n.tag === "code" && n.children[0] === "slug.js"));
  assert.ok(shown.nodes.some((n) => n.tag === "b" && n.children[0] === "Tests"));
  const links = shown.nodes.filter((n) => n.tag === "a").map((n) => n.attrs.href);
  assert.deepEqual(links, ["#/runs/run-2", "#/runs/run-1"], "each run of the opened ticket links to its page, newest first");
  assert.doesNotMatch(shown.text, /handbook\s+HB-1/, "the project filter leaves other projects out");

  // The page refreshes itself with a new run: the day, project and open ticket stay.
  const again = draw([...runs, made("run-5", "GR-3", "greeter", day(21, 15))]);
  assert.equal(again.nodes.find((n) => n.attrs["aria-pressed"] === "true")!.attrs.id, "ev-day-2026-12-20");
  assert.equal(again.nodes.find((n) => n.attrs.id === "ev-project")!.value, "greeter");
  assert.equal(again.nodes.find((n) => n.attrs.id === "ev-lane-greeter_GR-1")!.attrs["aria-expanded"], "true");
  assert.match(again.text, /Verify failed/);

  // A ticket with no title shows its id alone, and a chosen day that is gone goes back to the newest.
  const gone = draw([made("run-3", "HB-1", "handbook", day(22, 10), { title: null })]);
  assert.equal(gone.nodes.find((n) => n.attrs["aria-pressed"] === "true")!.attrs.id, "ev-day-2026-12-22");
  const who = gone.nodes.find((n) => n.attrs.class === "ev-who")!;
  assert.deepEqual(who.children.map(text), ["HB-1"]);
});

const DIAGNOSIS = { what: ["\"verify\" failed: 1 test fails.", "The first failing test, in verify: slug keeps accents."], fix: ["Run `convey retry run-1` once the test is fixed."] };

// Intent: CNV-158 - the opened run shows what happened and a possible fix in place of its raw reason.
test("an opened failed or needs-person run shows its diagnosis in place of its reason; a cancelled run keeps its reason", () => {
  const runs = [
    made("run-1", "GR-1", "greeter", day(23, 9), { state: "failed", reason: "RAW failed reason", diagnosis: DIAGNOSIS }),
    made("run-2", "GR-1", "greeter", day(23, 10), { state: "needs_person", reason: "RAW person reason", diagnosis: { what: ["Asked 3 times."], fix: ["Answer the plan."] } }),
    made("run-3", "GR-1", "greeter", day(23, 11), { state: "cancelled", reason: "cancelled by alice" }),
  ];
  const shown = draw(runs);
  click(shown.nodes.find((n) => n.attrs.id === "ev-lane-greeter_GR-1")!);
  const page = shown.page.flatMap(all);
  const said = shown.page.map(text).join(" ");
  const blocks = page.filter((n) => n.attrs.class === "diagnosis");
  assert.equal(blocks.length, 2);
  for (const block of blocks) assert.deepEqual(all(block).filter((n) => n.attrs.class === "heading").map(text), ["What happened", "Possible fix"]);
  for (const line of [...DIAGNOSIS.what.map((l) => l.replaceAll("`", "")), "Run", "convey retry run-1", "Asked 3 times.", "Answer the plan."]) assert.ok(said.includes(line), line);
  assert.doesNotMatch(said, /RAW/);
  assert.match(said, /cancelled by alice/);
});

test("a diagnosis block holds its lines as text, with code parts as code elements, and nothing for none", () => {
  Object.assign(globalThis, { document: { createElement: node } });
  try {
    const block = diagnosisBlock({ what: ["It printed <b>x</b>."], fix: ["Run `convey retry <run>`."] }) as Node;
    const items = all(block).filter((n) => n.tag === "li");
    assert.deepEqual(items[0]!.children, ["It printed <b>x</b>."]);
    assert.ok(!all(block).some((n) => n.tag === "b" && n.attrs.class !== "heading"));
    const code = all(items[1]!).find((n) => n.tag === "code")!;
    assert.deepEqual(code.children, ["convey retry <run>"]);
    assert.equal(diagnosisBlock(null), null);
    assert.equal(diagnosisBlock({ what: [], fix: [] }), null);
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
});
