// Intent: CNV-135 - a site-update step runs with the network open and hands on its lists; it needs a served site and a
// shared workflow; a site project never goes through the engine's dependency stage, on resume either.
// The wp-cli answers are made up by hand; none was captured from a real site.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Engine, loadDefinitions, LocalExecutor, SqliteJournal, validate, type Executor, type Ticket, type Workspace } from "@conveyor/kernel";
import { agentStandIn, forgeStandIn } from "./stand-ins.ts";
import { commitAll, sandbox, write } from "./support.ts";

const ticket = { id: "CNV-1", title: "Update the site", body: "", comments: [], labels: [], priority: 3 } as Ticket;
const DB = { host: "db", name: "wordpress", user: "wordpress", password: "wordpress" };
const URL = "https://buyer:s3cretpw@updates.example.test/pkg.zip?license_key=KEY-123";

function box(workflows: { [path: string]: string }, workflow: string, site = true) {
  const b = sandbox();
  let greeter = readFileSync(join(b.factory, "factory/projects/greeter.ts"), "utf8").replace('workflow: "fix-and-test"', `workflow: "${workflow}"`);
  if (site) greeter = greeter.replace("labels: {", 'site: { cms: "wordpress", docroot: ".", snapshot: "/srv/snapshots/greeter" },\n  labels: {');
  write(b.factory, {
    ...workflows,
    "factory/projects/greeter.ts": greeter,
    "factory/environments/node.ts": `import { environment } from "@conveyor/kernel";
export default environment("node-24", { image: "node:24-slim", site: { serve: "conveyor-serve", database: ${JSON.stringify(DB)} } });
`,
  });
  commitAll(b.factory, "test: a site project");
  return b;
}

const state = (offer: string | null) => JSON.stringify({ core: { version: "6.5.0", offer: null, downloadable: false }, plugins: [{ slug: "seo", version: offer ? "1.0" : "1.1", offer, downloadable: true, checked: true }], themes: [] });

/** An executor whose workspace serves a site, opens the network, and answers wp-cli with made-up outputs. */
function siteExecutor(seen: { open: boolean; wp: boolean[]; fetched: number; states: number }, fetch = true): Executor {
  const local = new LocalExecutor();
  return {
    async prepare(spec) {
      const ws: Workspace = await local.prepare(spec);
      const run = ws.run.bind(ws);
      return Object.assign(ws, {
        async loadSite() {},
        async openNetwork<T>(work: () => Promise<T>) {
          seen.open = true;
          try { return { value: await work(), hosts: ["updates.example.test"] }; } finally { seen.open = false; }
        },
        async run(command: string, signal: AbortSignal) {
          if (!/\bwp /.test(command)) return run(command, signal);
          seen.wp.push(seen.open);
          if (command.includes("wp eval")) return { exitCode: 0, output: state(seen.states++ ? null : "1.1") };
          if (command.includes("wp plugin update")) return { exitCode: 0, output: `Downloading update from ${URL}...\nSuccess.` };
          return { exitCode: 0, output: "" };
        },
        ...(fetch && { async fetchDependencies() { seen.fetched++; } }),
      });
    },
  };
}

async function drive(b: ReturnType<typeof sandbox>, executor: Executor, retry = false) {
  const store = new SqliteJournal(join(b.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: b.data, executor, backends: { agent: agentStandIn(), deliver: forgeStandIn() } });
  const runId = await engine.createRun({ loaded: await loadDefinitions(b.factory), root: b.factory, project: "greeter", ticket });
  const ends = [await engine.drive(runId)];
  if (retry) {
    await engine.retry(runId);
    ends.push(await engine.drive(runId));
  }
  const events = await store.events(runId);
  const reason = (await store.run(runId))!.reason;
  const step = events.find((e) => e.type === "step.finished" && e.step === "update")?.payload;
  const log = step?.artifacts?.log ? await engine.artifacts.read(runId, step.artifacts.log) : "";
  await store.close();
  return { ends, reason, step, log, events };
}

const fresh = () => ({ open: false, wp: [] as boolean[], fetched: 0, states: 0 });

const DEPS = `id: deps
title: Deps
steps:
  change: { kind: command, run: "echo '{}' > composer.json; echo '{\\"packages\\": []}' > composer.lock; test -f ../tried || { touch ../tried; exit 1; }", timeout: 1m }
flow: [change]
`;

test("a site project never uses the dependency stage, also when its run goes on; a code project still does", async () => {
  const siteSeen = fresh();
  const site = await drive(box({ "factory/workflows/deps.yaml": DEPS }, "deps"), siteExecutor(siteSeen), true);
  assert.deepEqual(site.ends, ["failed", "delivered"]);
  assert.equal(siteSeen.fetched, 0);
  const codeSeen = fresh();
  const code = await drive(box({ "factory/workflows/deps.yaml": DEPS }, "deps", false), siteExecutor(codeSeen), true);
  assert.deepEqual(code.ends, ["failed", "delivered"]);
  assert.ok(codeSeen.fetched >= 2, `fetched ${codeSeen.fetched} times: after the change and when the run went on`);
});

const UPDATING = `id: updating
title: Updating
steps:
  load: { kind: site }
  update: { kind: site-update }
flow: [load, update]
`;

test("a site-update step runs inside the open network only, hands on its lists with the hosts, and keeps no key", async () => {
  const seen = fresh();
  const { ends, step, log, events } = await drive(box({ "factory/workflows/updating.yaml": UPDATING }, "updating"), siteExecutor(seen));
  assert.deepEqual(ends, ["delivered"]);
  assert.ok(seen.wp.length > 0 && seen.wp.every(Boolean), "every wp command ran with the network open");
  assert.deepEqual(step!.output.updated, [{ name: "seo", kind: "plugin", from: "1.0", to: "1.1", via: "wp" }]);
  assert.deepEqual(step!.output.hosts, ["updates.example.test"]);
  assert.deepEqual(step!.output.pending, []);
  assert.match(log, /Downloading update from https:\/\/updates\.example\.test\/pkg\.zip$/m);
  for (const secret of ["KEY-123", "s3cretpw"]) assert.ok(!(JSON.stringify(events) + log).includes(secret), `${secret} is kept`);
});

test("a site-update step with no site served before fails plainly, and the run needs a person", async () => {
  const flow = "id: lone\ntitle: Lone\nsteps:\n  update: { kind: site-update }\nflow: [update]\n";
  const { ends, step, reason } = await drive(box({ "factory/workflows/lone.yaml": flow }, "lone"), siteExecutor(fresh()));
  assert.deepEqual(ends, ["needs_person"]);
  assert.match(step!.error, /no site step has served the site yet/);
  assert.match(reason!, /"update"/);
});

test("a project's own workflow with a site-update step is refused as opening the network", async () => {
  const b = box({ "factory/workflows/greeter/own.yaml": UPDATING.replace("id: updating", "id: own") }, "fix-and-test");
  const { definitions } = await loadDefinitions(b.factory);
  assert.ok(validate(definitions).includes(
    'factory/workflows/greeter/: workflow "own" opens the network in step "update"; only a shared workflow in factory/workflows/ may',
  ));
});
