// Intent: the task's "Done when", against real recorded runs: the page shows a
// running run's position moving from step to step; a finished run's per-step
// numbers match foundry stats; the comparison of two definitions commits matches
// foundry stats --compare; the page works with no outside network and writes
// nothing. The runs are real engine runs; only the model and forge are stand-ins.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { SqliteJournal } from "@foundry/kernel";
import { serveView } from "@foundry/web";
import { library } from "../../kernel/test/stand-ins.ts";
import { appears, clean, commitAll, runsIn, sandbox, steppingClock, write } from "../../kernel/test/support.ts";

const CLI = join(import.meta.dirname, "../../cli/src/foundry.ts");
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
  view = await serveView({ dataDir: box.data });
});
after(() => {
  view.server.closeAllConnections();
  view.server.close();
});

test("a finished run's per-step numbers match foundry stats for that run", async () => {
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
    for (const name of STEP_COLUMNS) assert.equal(page.steps[id].measures[name].text, numbers[name], `${id} ${name}`);
  }
  // The stand-in model states what a plan costs.
  assert.equal(page.steps.plan.measures.costUsd.text, "$0.0100");
  assert.equal(page.steps.verify.executions, 2);
  assert.deepEqual([page.run.state, page.current], ["delivered", null]);
});

test("two definitions commits side by side match foundry stats --compare", async () => {
  const printed = box.cli(["stats", "--compare", first, second]);
  assert.equal(printed.code, 0, printed.err);
  const data = await get(`/api/measures?a=${first}&b=${second}`);
  assert.deepEqual(data.chosen, [first, second]);
  const [flow] = data.workflows;
  assert.deepEqual([flow.workflow, flow.runs], ["agent-change", [2, 1]]);

  let section = "";
  let step: string | undefined;
  let compared = 0;
  for (const line of printed.out.split("\n")) {
    if (line === "runs" || line === "steps") section = line;
    step = /^  .*step=(\S+)/.exec(line)?.[1] ?? step;
    const row = /^    (\S+)\s+(\S+)\s+(\S+)$/.exec(line);
    if (!row) continue;
    const [, name, a, b] = row;
    const sides = section === "runs" ? flow.measures : flow.steps.find((s: any) => s.step === step).measures;
    if (!(name! in sides[0])) continue;
    assert.deepEqual([sides[0][name!].text, sides[1][name!].text], [a, b], `${section} ${step ?? ""} ${name}`);
    compared++;
  }
  // Fourteen run measures, and five for each of the seven steps.
  assert.equal(compared, 14 + 7 * 5);
  // Two of the first commit's runs: one delivered, one gave up.
  assert.deepEqual(flow.measures.map((m: any) => m.deliveryRate.text), ["50%", "100%"]);
});

test("a commit with no runs is refused with the reason", async () => {
  const response = await fetch(new URL(`/api/measures?a=${first}&b=ffffffff`, view.url));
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

test("the page needs nothing from outside this computer", async () => {
  for (const path of ["/", "/app.js", "/style.css"]) {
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

test("foundry serve serves the recorded runs", { timeout: 30_000 }, async (t) => {
  const serve = spawn(process.execPath, [CLI, "serve", "--port", "0", "--factory", box.factory, "--data", box.data], { env: clean() });
  t.after(() => void serve.kill());
  const [line] = await new Promise<string[]>((done) => createInterface(serve.stdout).once("line", (l) => done([l])));
  const url = /^runs: (http:\/\/127\.0\.0\.1:\d+\/)$/.exec(line!)![1]!;
  const runs = await (await fetch(new URL("/api/runs", url))).json() as { ticket: string }[];
  assert.ok(runs.some((r) => r.ticket === "GR-2"));
});
