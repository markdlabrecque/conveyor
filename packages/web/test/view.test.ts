// Intent: the task's "Done when", against real recorded runs: the page shows a
// running run's position moving from step to step; a finished run's per-step
// numbers match convey stats; the comparison of two definitions commits matches
// convey stats --compare; the page works with no outside network and writes
// nothing. The runs are real engine runs; only the model and forge are stand-ins.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { diagnose, SqliteJournal, StepError } from "@conveyor/kernel";
import { serveView } from "@conveyor/web";
import { forgeStandIn, library } from "../../kernel/test/stand-ins.ts";
import { appears, clean, commitAll, runsIn, sandbox, steppingClock, write } from "../../kernel/test/support.ts";

const CLI = join(import.meta.dirname, "../../cli/src/conveyor.ts");
const STEP_COLUMNS = ["durationMs", "costUsd", "inputTokens", "outputTokens", "gateWaitMs"];

let box: ReturnType<typeof sandbox>;
let view: Awaited<ReturnType<typeof serveView>>;
let first: string;
let second: string;
let finished: string;

const get = async (path: string) => {
  const response = await fetch(new URL(path, view.url));
  assert.equal(response.status, 200, path);
  return response.json() as Promise<any>;
};
const useWorkflow = (id: string, message: string) => {
  const path = "factory/projects/greeter.ts";
  const text = readFileSync(join(box.factory, path), "utf8").replace(/workflow: "[\w-]+",\n  labels/, `workflow: "${id}",\n  labels`);
  write(box.factory, { [path]: text });
  return commitAll(box.factory, message);
};

before(async () => {
  box = sandbox();
  first = useWorkflow("agent-change", "feat: use agents for greeter");
  const run = library(box, { now: steppingClock() });
  // GR-2 goes through both loops, so some of its steps run twice.
  finished = await run.create("greeter", { id: "GR-2", labels: ["breaks", "blocked"] });
  await run.engine.drive(finished);
  await run.engine.drive(await run.create("greeter", { id: "GR-3", labels: ["stays-broken"] }));
  write(box.factory, { "factory/agents/planner.md": "Plan the smallest change the ticket asks for.\n" });
  second = commitAll(box.factory, "feat: ask for smaller plans");
  await run.engine.drive(await run.create("greeter", { id: "GR-4" }));
  await run.store.close();
  view = await serveView({ dataDir: box.data, factory: box.factory });
});
after(() => {
  view.server.closeAllConnections();
  view.server.close();
});

test("a finished run's per-step numbers match convey stats for that run", async () => {
  const printed = box.cli(["stats", "--run", finished, "--by", "step"]);
  assert.equal(printed.code, 0, printed.err);
  const stats: { [step: string]: { [name: string]: string } } = {};
  let step = "";
  for (const line of printed.out.split("\nsteps\n")[1]!.split("\n")) {
    const head = /^  step=(\S+)/.exec(line);
    const value = /^    (\S+)\s+(\S+)/.exec(line);
    if (head) stats[(step = head[1]!)] = {};
    else if (value) stats[step]![value[1]!] = value[2]!;
  }
  const page = await get(`/api/runs/${finished}`);
  assert.deepEqual(Object.keys(stats).sort(), ["deliver", "fix", "implement", "plan", "review", "rework", "verify"]);
  for (const [id, numbers] of Object.entries(stats)) {
    assert.equal(page.steps[id].status, "succeeded", id);
    assert.equal(String(page.steps[id].executions), numbers.executions, id);
    for (const name of STEP_COLUMNS) assert.equal(page.steps[id].metrics[name].text, numbers[name], `${id} ${name}`);
  }
  // The stand-in model states what a plan costs.
  assert.equal(page.steps.plan.metrics.costUsd.text, "$0.0100");
  assert.equal(page.steps.verify.executions, 2);
  assert.deepEqual([page.run.state, page.current], ["delivered", null]);
});

// Intent: FOUN-85's "Figures must match convey stats" and "a comparison of two
// versions by number and date, defaulting to the newest two, that says what
// changed and warns when they share no ticket".
test("the metrics page compares the two newest versions, matching convey stats --compare", async () => {
  const printed = box.cli(["stats", "--compare", first, second]);
  assert.equal(printed.code, 0, printed.err);
  const data = await get("/api/metrics?project=");
  const { older, newer } = data.compare;
  assert.deepEqual(data.versions.map((v: any) => [v.number, v.id, v.subject]),
    [[1, first, "feat: use agents for greeter"], [2, second, "feat: ask for smaller plans"]]);
  assert.deepEqual([older.id, newer.id, older.runs, newer.runs], [first, second, 2, 1]);
  assert.deepEqual([older.tickets, newer.tickets], [["GR-2 (greeter)", "GR-3 (greeter)"], ["GR-4 (greeter)"]]);
  assert.deepEqual([data.compare.commits, data.compare.files], [["feat: ask for smaller plans"], ["factory/agents/planner.md"]]);

  let compared = 0;
  for (const line of printed.out.split("\nsteps\n")[0]!.split("\n")) {
    const row = /^    (\S+)\s+(\S+)\s+(\S+)$/.exec(line);
    if (!row || !(row[1]! in older.metrics)) continue;
    assert.deepEqual([older.metrics[row[1]!].text, newer.metrics[row[1]!].text], [row[2], row[3]], row[1]);
    compared++;
  }
  assert.equal(compared, 14);
  // Two of the first commit's runs: one delivered, one gave up.
  assert.deepEqual([older.metrics.deliveryRate.text, newer.metrics.deliveryRate.text], ["50%", "100%"]);
});

/** The blocks `convey stats` prints under one heading: a group's line, then its metrics. */
const printedBlocks = (args: string[], heading: "runs" | "steps") => {
  const printed = box.cli(["stats", ...args]);
  assert.equal(printed.code, 0, printed.err);
  const blocks: { group: string; metrics: { [name: string]: string } }[] = [];
  let section = "";
  for (const line of printed.out.split("\n")) {
    if (line === "runs" || line === "steps") section = line;
    else if (section !== heading) continue;
    else if (/^  \S/.test(line)) blocks.push({ group: line.trim(), metrics: {} });
    else {
      const row = /^    (\S+)\s+(\S+)$/.exec(line);
      if (row) blocks.at(-1)!.metrics[row[1]!] = row[2]!;
    }
  }
  return blocks;
};

// Intent: FOUN-85's "The server must hand the page per-run figures, not only
// averages. Figures must match convey stats" and "today's per-step averages
// kept in a folded table".
test("each run's own figures and the per-step averages match convey stats", async () => {
  const data = await get("/api/metrics?project=");
  assert.deepEqual(data.runs.map((r: any) => [r.ticket, r.state]), [["GR-2", "delivered"], ["GR-3", "needs_person"], ["GR-4", "delivered"]]);
  const money = (v: number) => `$${v.toFixed(4)}`;
  const time = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
  const share = ([part, whole]: number[]) => (whole ? `${((part! / whole) * 100).toFixed(0)}%` : "-");
  for (const run of data.runs) {
    const [{ metrics } = assert.fail("no block")] = printedBlocks(["--run", run.runId], "runs");
    assert.deepEqual(
      [money(run.costUsd), String(run.inputTokens), String(run.outputTokens), time(run.durationMs), time(run.gateWaitMs),
        String(run.fixRounds), String(run.ruleBlocks), String(run.unstableGates), share(run.firstGates), share(run.reviews)],
      ["costUsd", "inputTokens", "outputTokens", "durationMs", "gateWaitMs", "fixRounds", "ruleBlocks", "unstableGates",
        "verifyFirstTryRate", "reviewBlockRate"].map((name) => metrics[name]),
      run.ticket);
    assert.ok(run.checked && run.workingMs > 0 && run.workingMs + run.gateWaitMs <= run.durationMs, run.ticket);
  }
  // GR-2 is the ticket sent through both loops.
  assert.ok(data.runs[0].fixRounds > 0);

  const steps = printedBlocks(["--by", "workflow,step"], "steps");
  assert.equal(data.steps.length, steps.length);
  for (const row of data.steps) {
    const block = steps.find((b) => b.group === `workflow=${row.workflow} step=${row.step}`);
    for (const name of STEP_COLUMNS) assert.equal(row.metrics[name].text, block?.metrics[name], `${row.step} ${name}`);
  }
});

// Intent: FOUN-85's "filters for project and kind of work".
test("the project and kind of work filters leave only their runs", async () => {
  const counts = async (query: string) => {
    const data = await get(`/api/metrics?${query}`);
    return [data.runs.length, data.compare.older.runs + data.compare.newer.runs, data.metrics.deliveryRate.text];
  };
  assert.deepEqual(await counts("project=greeter&kind=new"), [3, 3, "67%"]);
  assert.deepEqual(await counts("project=&kind=revision"), [0, 0, "-"]);
});

// Intent: CNV-91: no figures until a project, or All projects, is chosen.
test("without a project, or with one that has no runs, the metrics answer only offers the projects", async () => {
  for (const path of ["/api/metrics", "/api/metrics?project=another"]) {
    const data = await get(path);
    assert.equal(data.project, null, path);
    assert.ok(data.total >= 3, path);
    assert.ok(data.projects.includes("greeter"), path);
    for (const key of ["runs", "metrics", "steps", "compare"]) assert.ok(!(key in data), `${path} has no ${key}`);
  }
  const chosen = await get("/api/metrics?project=greeter");
  assert.equal(chosen.project, "greeter");
  assert.ok(Array.isArray(chosen.runs));
});

// Intent: GH-5's "old web links must not 404": a ticket id, new or legacy, gives its newest run.
test("a run page asked for by a ticket id shows that ticket's newest run, and an unknown one is not found", async () => {
  const page = await get("/api/runs/GR-2");
  assert.deepEqual([page.run.runId, page.run.ticket], [finished, "GR-2"]);
  assert.equal((await fetch(new URL("/api/runs/GR-999", view.url))).status, 404);
});

// Intent: CNV-90: the page and its API are called Metrics; an old #/measures link opens it and the old API is gone.
test("the Metrics tab links to #/metrics, #/measures is sent there, and /api/measures is no longer answered", async () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  assert.match(html, /<a href="#\/metrics" id="nav-metrics">Metrics<\/a>/);
  const app = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(app, /if \(location\.hash === "#\/measures"\) history\.replaceState\(null, "", "#\/metrics"\);/);
  assert.equal((await fetch(new URL("/api/measures", view.url))).status, 404);
});

test("a commit with no runs is refused with the reason", async () => {
  const response = await fetch(new URL(`/api/metrics?project=&older=${first}&newer=ffffffff`, view.url));
  assert.equal(response.status, 400);
  assert.match((await response.json() as { error: string }).error, /no runs at definitions commit "ffffffff"/);
});

test("a running run's position moves from step to step", { timeout: 60_000 }, async (t) => {
  useWorkflow("fix-and-test", "feat: run commands for greeter");
  // Each of the two steps says it has started, then holds until the test writes to its pipe.
  for (const name of ["go-implement", "go-repair"]) execFileSync("mkfifo", [join(box.data, name)]);
  box.scripts(
    ": > ../../../at-implement; cat ../../../go-implement; echo 'export const slug = (title) => title;' > slug.js",
    `: > ../../../at-repair; cat ../../../go-repair; echo 'export const slug = (title) => title.toLowerCase().trim().replace(/\\s+/g, "-");' > slug.js`,
  );
  const run = spawn(process.execPath,
    [CLI, "run", "--project", "greeter", "--ticket", box.ticket("GR-9"), "--factory", box.factory, "--data", box.data],
    { env: clean() });
  t.after(() => void run.kill());
  let out = "";
  run.stdout.on("data", (chunk) => (out += chunk));
  const ended = new Promise((done) => run.on("close", done));
  const release = (name: string) => execFileSync("sh", ["-c", `echo go > "$0"`, join(box.data, name)], { timeout: 20_000 });
  const position = async () => {
    const [latest] = await get("/api/runs");
    const page = await get(`/api/runs/${latest.runId}`);
    return { list: latest.current, page: page.current, state: page.run.state, verify: page.steps.verify.status, repair: page.steps.repair.status };
  };

  await appears(box.data, "at-implement", t.signal);
  assert.deepEqual(await position(), { list: "implement", page: "implement", state: "running", verify: "not reached", repair: "not reached" });
  release("go-implement");
  await appears(box.data, "at-repair", t.signal);
  assert.deepEqual(await position(), { list: "repair", page: "repair", state: "running", verify: "failed", repair: "running" });
  release("go-repair");
  await ended;
  assert.equal(runsIn(out)[0]?.state, "delivered", out);
  assert.deepEqual(await position(), { list: null, page: null, state: "delivered", verify: "succeeded", repair: "succeeded" });
});

// Intent: CNV-158 - a failed and a needs-person run carry what happened and a possible fix; other runs carry none.
test("a run that stopped short has its diagnosis on its run page and in /api/runs, and a delivered run has none", async () => {
  const own = sandbox();
  const path = "factory/projects/greeter.ts";
  write(own.factory, { [path]: readFileSync(join(own.factory, path), "utf8").replace(/workflow: "[\w-]+",\n  labels/, 'workflow: "agent-change",\n  labels') });
  commitAll(own.factory, "feat: use agents for greeter");
  const kept = library(own, { now: steppingClock() });
  const broken = await kept.create("greeter", { id: "GR-5", labels: ["stays-broken"] });
  await kept.engine.drive(broken);
  const fine = await kept.create("greeter", { id: "GR-6" });
  await kept.engine.drive(fine);
  await kept.store.close();
  const refusing = library(own, { now: steppingClock(), backends: { agent: { run: async () => { throw new StepError("the login has expired", "refused"); } }, deliver: forgeStandIn() } });
  const refused = await refusing.create("greeter", { id: "GR-7" });
  await refusing.engine.drive(refused);
  const events = { [broken]: await refusing.store.events(broken), [refused]: await refusing.store.events(refused) };
  await refusing.store.close();
  const served = await serveView({ dataDir: own.data, factory: own.factory });
  try {
    const read = async (at: string) => (await fetch(new URL(at, served.url))).json() as Promise<any>;
    const list = await read("/api/runs");
    for (const [id, state] of [[broken, "needs_person"], [refused, "failed"]] as const) {
      const page = await read(`/api/runs/${id}`);
      assert.equal(page.run.state, state);
      assert.ok(page.diagnosis.what.length > 0 && page.diagnosis.fix.length > 0);
      assert.deepEqual(page.diagnosis, diagnose(events[id]!));
      assert.deepEqual(list.find((r: { runId: string }) => r.runId === id).diagnosis, page.diagnosis);
    }
    const page = await read(`/api/runs/${fine}`);
    assert.deepEqual([page.run.state, page.diagnosis], ["delivered", null]);
    assert.equal(list.find((r: { runId: string }) => r.runId === fine).diagnosis, null);
  } finally {
    served.server.closeAllConnections();
    served.server.close();
  }
});

test("the page needs nothing from outside this computer", async () => {
  for (const path of ["/", "/app.js", "/now.js", "/metrics.js", "/clutter.js", "/events.js", "/ask.js", "/answer.js", "/style.css", "/theme.js", "/polish.js", "/scroll.js"]) {
    const response = await fetch(new URL(path, view.url));
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-security-policy")!, /^default-src 'self';/);
    // The one address is the SVG namespace, which is a name and is never fetched.
    const addresses = (await response.text()).replaceAll("http://www.w3.org/2000/svg", "").match(/https?:\/\/|(src|href)="\/\/|@import/g);
    assert.equal(addresses, null, path);
  }
});

test("the page only reads, and answers only for a loopback name", async () => {
  assert.equal((view.server.address() as { address: string }).address, "127.0.0.1");
  assert.equal((await fetch(new URL("/api/runs", view.url), { method: "POST" })).status, 405);
  const foreign = await new Promise<number>((done, failed) => {
    request(new URL("/api/runs", view.url), { headers: { host: "example.com" } }, (response) => {
      response.resume();
      done(response.statusCode!);
    }).on("error", failed).end();
  });
  assert.equal(foreign, 403);
});

test("with an extra host name the page answers to it as well, and to no other", async (t) => {
  const named = await serveView({ dataDir: box.data, allowHost: "machine.example.ts.net" });
  t.after(() => void named.server.close());
  const status = (host: string, url = named.url) => new Promise<number>((done, failed) => {
    request(new URL("/api/runs", url), { headers: { host } }, (response) => done(response.resume().statusCode!)).on("error", failed).end();
  });
  assert.deepEqual([await status("machine.example.ts.net:4680"), await status("machine.example.ts.net"), await status("localhost")], [200, 200, 200]);
  assert.deepEqual([await status("other.example.ts.net"), await status("machine.example.ts.net.evil.example")], [403, 403]);
  assert.equal(await status("machine.example.ts.net", view.url), 403, "with none configured");
});

test("reading writes nothing: no journal is made, and an open one takes no event", async (t) => {
  const empty = join(box.base, "nothing-yet");
  const other = await serveView({ dataDir: empty });
  t.after(() => void other.server.close());
  assert.deepEqual(await (await fetch(new URL("/api/runs", other.url))).json(), []);
  assert.equal(existsSync(empty), false);
  const reader = new SqliteJournal(join(box.data, "journal.sqlite"), Date.now, { readOnly: true });
  t.after(() => reader.close());
  await assert.rejects(reader.append(finished, { type: "run.cancel_requested" }), /readonly/);
});

test("convey serve serves the recorded runs", { timeout: 30_000 }, async (t) => {
  const serve = spawn(process.execPath, [CLI, "serve", "--port", "0", "--factory", box.factory, "--data", box.data], { env: clean() });
  t.after(() => void serve.kill());
  const [line] = await new Promise<string[]>((done) => createInterface(serve.stdout).once("line", (l) => done([l])));
  const url = /^runs: (http:\/\/127\.0\.0\.1:\d+\/)$/.exec(line!)![1]!;
  const runs = await (await fetch(new URL("/api/runs", url))).json() as { ticket: string }[];
  assert.ok(runs.some((r) => r.ticket === "GR-2"));
});
