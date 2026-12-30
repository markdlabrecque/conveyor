// Intent: CNV-131 - a site step loads the snapshot and hands on only the address; a run that goes on later loads the
// snapshot again, since the site's database is never put back; an executor that cannot serve a site fails plainly.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Engine, loadDefinitions, LocalExecutor, SqliteJournal, type Executor, type SiteLoad, type Ticket } from "@conveyor/kernel";
import { agentStandIn, forgeStandIn } from "./stand-ins.ts";
import { commitAll, sandbox, write } from "./support.ts";

const ticket = { id: "CNV-1", title: "Update the site", body: "", comments: [], labels: [], priority: 3 } as Ticket;
const DB = { host: "db", name: "wordpress", user: "wordpress", password: "wordpress" };

function box() {
  const b = sandbox();
  const greeter = join(b.factory, "factory/projects/greeter.ts");
  write(b.factory, {
    "factory/projects/greeter.ts": readFileSync(greeter, "utf8").replace('workflow: "fix-and-test"', 'workflow: "site-copy"')
      .replace('labels: {', 'site: { cms: "wordpress", docroot: "web", tablePrefix: "shop_", snapshot: "/srv/snapshots/greeter" },\n  labels: {'),
    "factory/environments/node.ts": `import { environment } from "@conveyor/kernel";
export default environment("node-24", { image: "node:24-slim", site: { serve: "conveyor-serve", database: ${JSON.stringify(DB)} } });
`,
    "factory/workflows/site-copy.yaml": `id: site-copy
title: Site copy
steps:
  load: { kind: site }
  after: { kind: command, run: "test -f ../tried || { touch ../tried; exit 1; }", timeout: 1m }
flow: [load, after]
`,
  });
  commitAll(b.factory, "test: a site project");
  return b;
}

async function drive(executor: Executor | undefined, retry: boolean) {
  const b = box();
  const store = new SqliteJournal(join(b.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: b.data, ...(executor && { executor }), backends: { agent: agentStandIn(), deliver: forgeStandIn() } });
  const runId = await engine.createRun({ loaded: await loadDefinitions(b.factory), root: b.factory, project: "greeter", ticket });
  const ends = [await engine.drive(runId)];
  if (retry) {
    await engine.retry(runId);
    ends.push(await engine.drive(runId));
  }
  const events = await store.events(runId);
  const reason = (await store.run(runId))!.reason;
  await store.close();
  return { ends, reason, load: events.find((e) => e.type === "step.finished" && e.step === "load")?.payload };
}

test("a site step loads the snapshot, hands on only the address, and a retried run loads it again", async () => {
  const loads: SiteLoad[] = [];
  const local = new LocalExecutor();
  const executor: Executor = {
    async prepare(spec) {
      return Object.assign(await local.prepare(spec), { async loadSite(load: SiteLoad) { loads.push(load); } });
    },
  };
  const { ends, load } = await drive(executor, true);
  assert.deepEqual(ends, ["failed", "delivered"]);
  assert.deepEqual(load!.output, { url: "http://localhost:8080" });
  assert.deepEqual(loads, [0, 1].map(() => ({
    snapshot: "/srv/snapshots/greeter", docroot: "web", tablePrefix: "shop_", serve: "conveyor-serve", database: DB,
  })), "loaded by the step, then again when the retried run went on");
});

test("an executor that cannot serve a site fails the step plainly, and the run needs a person", async () => {
  const { ends, reason, load } = await drive(undefined, false);
  assert.deepEqual(ends, ["needs_person"]);
  assert.match(load!.error, /this executor cannot serve a site/);
  assert.match(reason!, /"load"/);
});
