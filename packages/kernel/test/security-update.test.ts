// Intent: CNV-137 - the shared security-update workflow runs the whole routine on a site project: install the locked
// dependencies, check, capture, update, capture again, judge, and only a pass delivers. A fail pushes nothing; nothing to
// update ends delivered with no delivery, no picture and no model call after the check.
// CNV-139 - a Composer failure in the update is repaired once by the site-repairer agent, with the network open, and
// the recheck decides; with no failure there is no agent call and the recheck hands on the update's result.
// The wp-cli state, Composer answers (the conflict text too) and pictures below are made up by hand; none was captured
// from a real site, and real conflict output still needs a capture. The judge, risk rater and repairer are played.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  encode, Engine, history, loadDefinitions, LocalExecutor, SqliteJournal, validate,
  type AgentBackend, type CapturedPage, type Executor, type Json, type Ticket, type Workspace,
} from "@conveyor/kernel";
import { forgeStandIn } from "./stand-ins.ts";
import { scratch } from "./scratch.ts";
import { commitAll, git, sandbox, write } from "./support.ts";

const REAL = (path: string) => fileURLToPath(new URL(`../../../factory/${path}`, import.meta.url));
const ticket = { id: "CNV-9", title: "Security update", body: "", comments: [], labels: [], priority: 3 } as Ticket;
const PAGES = [{ name: "00-home", path: "/" }, { name: "01-news", path: "/news/" }];
const DB = { host: "db", name: "wordpress", user: "wordpress", password: "wordpress" };

/** A white picture; `dot` turns one pixel black, as a changed date would. */
const png = (dot = false) => {
  const data = Buffer.alloc(100 * 80 * 4, 255);
  if (dot) data.set([0, 0, 0, 255], 4 * 100 * 40);
  return encode({ width: 100, height: 80, data });
};

/** The sandbox factory with the real security-update workflow and its agents, and a site project that offers it. */
function box(files: { [path: string]: string } = {}) {
  const b = sandbox();
  const snapshot = scratch("snapshot");
  mkdirSync(join(snapshot, "files"));
  writeFileSync(join(snapshot, "db.sql.gz"), "made-up dump");
  const greeter = readFileSync(join(b.factory, "factory/projects/greeter.ts"), "utf8")
    .replace('workflow: "fix-and-test"', 'workflow: "security-update"')
    .replace("labels: {", `site: { cms: "wordpress", docroot: ".", snapshot: ${JSON.stringify(snapshot)} },\n  labels: {`);
  write(b.factory, {
    "factory/workflows/security-update.yaml": readFileSync(REAL("workflows/security-update.yaml"), "utf8"),
    "factory/agents/site-judge.md": readFileSync(REAL("agents/site-judge.md"), "utf8"),
    "factory/agents/risk-rater.md": readFileSync(REAL("agents/risk-rater.md"), "utf8"),
    "factory/agents/site-repairer.md": readFileSync(REAL("agents/site-repairer.md"), "utf8"),
    "factory/agents/site.ts": `export { siteJudge, riskRater, siteRepairer } from ${JSON.stringify(REAL("agents/agents.ts"))};\n`,
    "factory/projects/greeter.ts": greeter,
    "factory/environments/node.ts": `import { environment } from "@conveyor/kernel";
export default environment("node-24", { image: "node:24-slim", site: { serve: "conveyor-serve", database: ${JSON.stringify(DB)} } });
`,
  });
  commitAll(b.factory, "test: a site project with the security update");
  const repo = join(b.base, "greeter");
  write(repo, { ".claude/ab-screenshot.json": JSON.stringify({ pages: PAGES }), "wp-content/plugins/seo/seo.php": "<?php // 1.0\n", ...files });
  commitAll(repo, "chore: the site");
  return { b, repo };
}

const state = (offer: string | null) => JSON.stringify({
  core: { version: "6.5.0", offer: null, downloadable: false },
  plugins: [{ slug: "seo", version: offer ? "1.0" : "1.1", offer, downloadable: true, checked: true }], themes: [],
});

interface Play {
  /** WordPress's update state at each read: the check, before the update and the second check. */
  states: (string | null)[];
  /** The pictures of the second capture, by page; the same as the baseline when not set. */
  after?: { [page: string]: Buffer };
  install?: { exitCode: number; output: string };
  judge?: { name: string; verdict: string; reason: string }[];
  /** The answer of `composer update` in the update step. */
  update?: { exitCode: number; output: string };
  /** The answers of the Composer dry runs, in order: the check, the update's second check and the recheck. */
  dry?: { exitCode: number; output: string }[];
  /** The played site-repairer: changes the files in its working directory and returns its changes. */
  repair?: (dir: string) => Json;
}

interface Seen { order: string[]; pictures: number; open: boolean; repairOpen?: boolean }

function executor(play: Play, seen: Seen): Executor {
  const local = new LocalExecutor();
  let reads = 0, captures = 0, dries = 0;
  return {
    async prepare(spec) {
      const ws: Workspace = await local.prepare(spec);
      const run = ws.run.bind(ws);
      return Object.assign(ws, {
        async loadSite() {},
        async openNetwork<T>(work: () => Promise<T>) {
          seen.open = true;
          try { return { value: await work(), hosts: ["downloads.wordpress.org"] }; } finally { seen.open = false; }
        },
        async capture({ pages }: { pages: typeof PAGES }) {
          seen.order.push("capture");
          const second = captures++ > 0;
          const shot = (p: typeof PAGES[number]): CapturedPage => {
            const picture = (second && play.after?.[p.name]) || png();
            return { ...p, status: 200, phpErrors: [], hosts: [], pictures: [{ png: picture, top: 0, width: 100, height: 80 }] };
          };
          return { pages: pages.map(shot), notes: [] };
        },
        async run(command: string, signal: AbortSignal) {
          if (command.startsWith("composer install")) {
            seen.order.push("composer install");
            return play.install ?? { exitCode: 0, output: "Installing dependencies from lock file\nNothing to install, update or remove" };
          }
          if (command.startsWith("composer audit")) return { exitCode: 0, output: '{"advisories": []}' };
          if (command.startsWith("composer outdated")) return { exitCode: 0, output: '{"installed": []}' };
          if (command.includes("--dry-run")) return play.dry?.[Math.min(dries++, play.dry.length - 1)] ?? { exitCode: 0, output: "Nothing to modify in lock file" };
          if (command.startsWith("composer update")) return play.update ?? { exitCode: 0, output: "" };
          if (command.startsWith("composer")) return { exitCode: 0, output: "" };
          if (!/\bwp /.test(command)) return run(command, signal);
          if (command.includes("wp eval")) {
            seen.order.push("wp eval");
            return { exitCode: 0, output: state(play.states[Math.min(reads++, play.states.length - 1)]!) };
          }
          if (command.includes("wp plugin update")) writeFileSync(join(ws.dir, "wp-content/plugins/seo/seo.php"), "<?php // 1.1\n");
          return { exitCode: 0, output: "Success." };
        },
      });
    },
  };
}

async function drive(play: Play, files: { [path: string]: string } = {}) {
  const { b, repo } = box(files);
  const seen: Seen = { order: [], pictures: 0, open: false };
  const agents: string[] = [];
  const agent: AgentBackend = {
    async run({ agent: a, pictures, workspace }) {
      agents.push(a.name);
      const usage = { inputTokens: 100, outputTokens: 10, costUsd: 0.001, turns: 1 };
      if (a.name === "site-judge") {
        seen.pictures = pictures?.filter((p) => p.png).length ?? 0;
        return { output: { pages: play.judge ?? [] } as unknown as Json, usage };
      }
      if (a.name === "site-repairer" && play.repair) {
        seen.repairOpen = seen.open;
        return { output: play.repair(workspace.dir), usage };
      }
      if (a.name === "risk-rater") return { output: { items: [{ name: "seo", risk: "low", reason: "A patch release." }] }, usage };
      throw new Error("the stand-in model gives no diagnosis");
    },
  };
  const forge = forgeStandIn();
  const handed: Json[] = [];
  const deliver = forge.deliver.bind(forge);
  forge.deliver = async (request) => { handed.push(request.input as Json); return deliver(request); };
  const store = new SqliteJournal(join(b.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: b.data, executor: executor(play, seen), backends: { agent, deliver: forge } });
  const runId = await engine.createRun({ loaded: await loadDefinitions(b.factory), root: b.factory, project: "greeter", ticket });
  const end = await engine.drive(runId);
  const events = await store.events(runId);
  const reason = (await store.run(runId))!.reason;
  await store.close();
  const steps = Object.fromEntries(history(events).map((r) => [r.step, r]));
  const branches = [repo, join(b.data, "runs", runId, "workspace")].map((dir) => git(dir, "branch", "--list", "--all", "*conveyor*"));
  const stages = events.filter((e) => e.type === "stage.started").map((e) => e.payload.stage);
  return { end, reason, steps, stages, seen, handed, order: seen.order, pictures: seen.pictures, agents: agents.filter((n) => n !== "diagnoser"), delivered: forge.delivered.size, branches };
}

const noBranch = (r: Awaited<ReturnType<typeof drive>>) => assert.deepEqual(r.branches, ["", ""]);

test("the real factory validates with the security-update workflow", async () => {
  const { definitions } = await loadDefinitions(fileURLToPath(new URL("../../..", import.meta.url)), { dirty: true });
  assert.deepEqual(validate(definitions), []);
  const flow = definitions.workflows["security-update"]!;
  assert.deepEqual(Object.values(flow.steps).filter((s) => ["human", "gate"].includes(s.kind)), [], "no plan, approval or gate step");
  assert.equal(flow.steps.plan, undefined);
});

test("identical pictures and nothing pending pass with no judge call, and one merge request is opened", async () => {
  const r = await drive({ states: ["1.1", "1.1", null] });
  assert.equal(r.end, "delivered", r.reason ?? "");
  assert.deepEqual(r.agents, ["risk-rater"]);
  assert.equal(r.delivered, 1);
  assert.equal((r.steps.verdict!.output as { passed: boolean }).passed, true);
  assert.equal(r.steps.judge, undefined);
});

test("a changed date the judge rates the same passes, and the judge sees both pictures of the pair", async () => {
  const r = await drive({ states: ["1.1", "1.1", null], after: { "01-news": png(true) }, judge: [{ name: "01-news", verdict: "same", reason: "Only the date changed." }] });
  assert.equal(r.end, "delivered", r.reason ?? "");
  assert.deepEqual(r.agents, ["site-judge", "risk-rater"]);
  assert.equal(r.pictures, 2);
  assert.equal(r.delivered, 1);
});

test("a page the judge finds materially different fails: a person is needed and no branch exists", async () => {
  const r = await drive({ states: ["1.1", "1.1", null], after: { "00-home": png(true) }, judge: [{ name: "00-home", verdict: "material", reason: "The footer is gone." }] });
  assert.equal(r.end, "needs_person");
  assert.match(r.reason!, /"verdict".*00-home: The footer is gone/);
  assert.deepEqual(r.steps.verdict!.output, { passed: false, pages: [{ name: "00-home", reason: "The footer is gone." }], pending: [] });
  assert.equal(r.delivered, 0);
  assert.equal(r.steps.risk, undefined);
  noBranch(r);
});

test("an update still pending after the update fails, though the pictures are the same", async () => {
  const r = await drive({ states: ["1.1", "1.1", "1.1"] });
  assert.equal(r.end, "needs_person");
  assert.deepEqual((r.steps.verdict!.output as { pending: Json }).pending, [{ name: "seo", version: "1.0", offered: "1.1", reason: "still offered after the update" }]);
  assert.equal(r.delivered, 0);
  noBranch(r);
});

test("nothing to update ends delivered with no delivery, no picture and no model call, and the install still runs", async () => {
  const r = await drive({ states: [null] }, { "composer.json": "{}\n", "composer.lock": '{"packages": []}\n' });
  assert.equal(r.end, "delivered", r.reason ?? "");
  assert.deepEqual(r.order, ["composer install", "wp eval"]);
  assert.deepEqual(r.agents, []);
  assert.equal(r.delivered, 0);
  assert.equal((r.steps.check!.output as { nothing: boolean }).nothing, true);
  assert.deepEqual(Object.keys(r.steps), ["preflight", "copy", "check"]);
});

const COMPOSER = {
  "composer.json": JSON.stringify({ require: { "wpackagist-plugin/shop": "^2.8" }, extra: { "installer-paths": { "wp-content/plugins/{$name}/": ["type:wordpress-plugin"] } } }),
  "composer.lock": JSON.stringify({ packages: [{ name: "wpackagist-plugin/shop", version: "2.8.0", type: "wordpress-plugin" }] }),
};

test("on a site whose plugin comes from Composer the install runs before the update check and the baseline pictures", async () => {
  const r = await drive({ states: ["1.1", "1.1", null] }, COMPOSER);
  assert.equal(r.end, "delivered", r.reason ?? "");
  assert.equal(r.order[0], "composer install");
  assert.ok(r.order.indexOf("composer install") < r.order.indexOf("wp eval"));
  assert.ok(r.order.indexOf("wp eval") < r.order.indexOf("capture"));
  assert.equal((r.steps.check!.output as { installed: boolean }).installed, true);
});

test("a failed install needs a person, naming the install, with no picture, no delivery and no branch", async () => {
  const r = await drive({ states: ["1.1"], install: { exitCode: 2, output: "Your lock file does not contain a compatible set of packages." } }, COMPOSER);
  assert.equal(r.end, "needs_person");
  assert.match(r.reason!, /stopped at "check": the locked dependencies could not be installed: Your lock file/);
  assert.equal(r.order.filter((o) => o === "capture").length, 0);
  assert.deepEqual(r.agents, []);
  assert.equal(r.delivered, 0);
  noBranch(r);
});

test("a project's own workflow with a site-check step is refused as opening the network", async () => {
  const { b } = box();
  write(b.factory, { "factory/workflows/greeter/own.yaml": "id: own\ntitle: Own\nsteps:\n  load: { kind: site }\n  check: { kind: site-check }\nflow: [load, check]\n" });
  commitAll(b.factory, "test: an own workflow");
  const { definitions } = await loadDefinitions(b.factory);
  assert.ok(validate(definitions).includes(
    'factory/workflows/greeter/: workflow "own" opens the network in step "check"; only a shared workflow in factory/workflows/ may',
  ));
});

const CONFLICT = { exitCode: 2, output: "Your requirements could not be resolved to an installable set of packages.\n  Problem 1\n    - wpackagist-plugin/shop 2.9.1 requires php-http/client ^2.0" };
const CHANGE = { kind: "constraint-changed", name: "php-http/client", from: "^1.0", to: "^1.4", why: "1.4 satisfies shop 2.9.1 within the installed major." };

test("a Composer conflict is repaired once with the network open, the recheck passes it, and the repair is handed to the merge request", async () => {
  const r = await drive({
    states: ["1.1", "1.1", null], update: CONFLICT, dry: [{ exitCode: 0, output: "" }, CONFLICT, { exitCode: 0, output: "" }],
    repair: (dir) => {
      writeFileSync(join(dir, "composer.json"), JSON.stringify({ ...JSON.parse(COMPOSER["composer.json"]), require: { "wpackagist-plugin/shop": "^2.8", "php-http/client": "^1.4" } }));
      return { changes: [CHANGE], summary: "Raised php-http/client within its major." };
    },
  }, COMPOSER);
  assert.equal(r.end, "delivered", r.reason ?? "");
  assert.equal((r.steps.update!.output as { repairable: boolean }).repairable, true);
  assert.deepEqual(r.agents, ["site-repairer", "risk-rater"]);
  assert.equal(r.seen.repairOpen, true, "the repair ran with the network open");
  const recheck = r.steps.recheck!.output as { repairs: Json; repairFiles: string[]; pending: Json; failed: Json };
  assert.deepEqual(recheck.repairs, [CHANGE]);
  assert.deepEqual(recheck.repairFiles, ["composer.json"]);
  assert.deepEqual([recheck.pending, recheck.failed], [[], []]);
  assert.ok(!r.stages.includes("dependencies"), "no dependency stage after the repair");
  assert.equal(r.delivered, 1);
  const given = r.handed[0] as { vendor: { result: string }; inputs: { recheck: { repairs: Json } } };
  assert.equal(given.vendor.result, "recheck");
  assert.deepEqual(given.inputs.recheck.repairs, [CHANGE]);
});

test("a repair that leaves the conflict fails: the conflict is pending, a person is needed and nothing is delivered", async () => {
  const r = await drive({
    states: ["1.1", "1.1", null], update: CONFLICT, dry: [{ exitCode: 0, output: "" }, CONFLICT],
    repair: () => ({ changes: [], summary: "Could not resolve the conflict." }),
  }, COMPOSER);
  assert.equal(r.end, "needs_person");
  const pending = (r.steps.verdict!.output as { pending: { name: string; reason: string }[] }).pending;
  assert.deepEqual(pending.map((p) => p.name), ["composer"]);
  assert.match(pending[0]!.reason, /^does not resolve: .*php-http\/client \^2\.0/s);
  assert.equal(r.delivered, 0);
  noBranch(r);
});

test("with no failure there is no repair call, and the recheck hands on the update's result unchanged", async () => {
  const r = await drive({ states: ["1.1", "1.1", null] }, COMPOSER);
  assert.equal(r.end, "delivered", r.reason ?? "");
  assert.deepEqual(r.agents, ["risk-rater"]);
  assert.equal(r.steps.repair, undefined);
  assert.deepEqual(r.steps.recheck!.output, r.steps.update!.output);
});

test("a repair that edits a file and then fails is still rechecked, and its edit is listed", async () => {
  const r = await drive({
    states: ["1.1", "1.1", null], update: CONFLICT, dry: [{ exitCode: 0, output: "" }, CONFLICT, { exitCode: 0, output: "" }],
    repair: (dir) => {
      writeFileSync(join(dir, "composer.json"), JSON.stringify({ require: { "wpackagist-plugin/shop": "^2.8", "php-http/client": "^1.4" } }));
      throw new Error("out of turns");
    },
  }, COMPOSER);
  assert.equal(r.steps.repair!.status, "error");
  const recheck = r.steps.recheck!.output as { repairs: Json; repairFiles: string[] };
  assert.deepEqual(recheck.repairs, []);
  assert.deepEqual(recheck.repairFiles, ["composer.json"]);
});
