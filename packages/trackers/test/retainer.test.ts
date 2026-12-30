// Intent: CNV-129. Site projects that share one GitLab ticket repository each take only the ticket whose `Repo:` line
// names their code repository: its id uses the project's prefix and the issue's number, its comments, labels and
// assignee go to the ticket repository, and its branch and merge request go to the project's code repository. A ticket
// with no line, a line naming no project, or lines naming two gets one comment and conveyor:needs-person, whichever
// projects poll, and no run. GitLab and the model are played; the engine, the factory and git are the real ones.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Engine, Scheduler, SqliteJournal, ticketPrefixOf, type Project } from "@conveyor/kernel";
import { GitLabForge, GitLabTickets, Intake, TicketDeliverer } from "@conveyor/trackers";
import { standIn, USERS } from "./gitlab-stand-in.ts";
import { box, commitAll, git, playedModel, write, type Play } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const TICKETS = "team/retainers";
const SITES = { wpa: "sites/alpha", wpb: "sites/beta", wpc: "sites/gamma" };
const servers: Awaited<ReturnType<typeof standIn>>[] = [];
after(async () => void (await Promise.all(servers.map((s) => s.close()))));

const site = (id: keyof typeof SITES, extra: string) => `import { project } from "@conveyor/kernel";
export default project("${id}", {
  repo: "./.conveyor/mirrors/${id}.git",
  ticketPrefix: "${id.toUpperCase()}",
  tracker: { kind: "gitlab", repository: "${SITES[id]}", ticketRepository: "${TICKETS}"${extra} },
  environment: "node-24",
  gates: [{ name: "test", run: "node --test" }, { name: "style", run: "node scripts/check-style.mjs" }],
  workflow: "careful-development",
  tracking: { labels: { start: { add: ["In Progress"] } } },
${id === "wpc" ? "  paused: true,\n" : ""}});
`;

async function setup(play: Play = {}) {
  const made = box();
  write(made.factory, {
    "factory/projects/wpa.ts": site("wpa", ', assignee: "alice"'),
    "factory/projects/wpb.ts": site("wpb", ""),
    "factory/projects/wpc.ts": site("wpc", ""),
  });
  commitAll(made.factory, "chore: three sites share one ticket repository");
  for (const name of ["alpha", "beta"]) git(made.base, "clone", "--quiet", "--bare", made.repo, join(made.base, `${name}.git`));
  const gitlab = await standIn(made.base, [TICKETS, ...Object.values(SITES)]);
  servers.push(gitlab);
  const model = playedModel(play);
  const options = (p: Project) => ({
    ...gitlab.options, repository: String(p.tracker!.repository), ticketRepository: String(p.tracker!.ticketRepository), prefix: ticketPrefixOf(p),
  });
  const engine = new Engine({
    store: new SqliteJournal(join(made.data, "journal.sqlite")), dataDir: made.data,
    backends: { agent: model.backend, deliver: new TicketDeliverer((p) => new GitLabForge(options(p))) },
  });
  const scheduler = new Scheduler(engine);
  const warnings: string[] = [];
  const intake = new Intake({
    engine, scheduler, root: made.factory,
    tracker: (p) => (p.id in SITES ? { source: new GitLabTickets(options(p)), forge: new GitLabForge(options(p)), label: "conveyor:ready" } : null),
    owns: (id) => /^WP[ABC]-/.test(id),
    warn: (message) => void warnings.push(message),
  });
  const runs = () => engine.store.runs();
  const settle = async () => {
    await until(async () => (await runs()).every((r) => r.state !== "queued" && r.state !== "running"));
    for (const run of await runs()) await scheduler.settled(run.runId);
  };
  const tick = async () => {
    await intake.tick();
    await settle();
  };
  const approveAll = async () => {
    for (const run of (await runs()).filter((r) => r.state === "waiting")) {
      await engine.answerGate(run.runId, "approve", "approve");
      scheduler.submit(run.runId);
      await until(async () => (await engine.store.run(run.runId))!.finishedAt !== null);
    }
    await settle();
  };
  const issue = (iid: number, title: string, description: string) => gitlab.issue(iid, title, description, ["conveyor:ready"], TICKETS);
  return { gitlab, model, engine, runs, tick, approveAll, issue, warnings };
}

const until = async (what: () => Promise<boolean> | boolean) => {
  const deadline = Date.now() + 30_000;
  while (!(await what())) {
    assert.ok(Date.now() < deadline, "timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const ours = (notes: { body: string }[]) => notes.filter((n) => n.body.includes("<!-- conveyor-comment"));

test("two site projects sharing a ticket repository each take only their own ticket", async () => {
  const t = await setup();
  const forA = t.issue(1, "Slugs keep extra spaces as dashes", "slug() should trim.\n\n**Repo:** https://127.0.0.1/sites/alpha.git");
  const forB = t.issue(2, "Slugs trim both ends", `slug() should trim.\n\n- Repository: [beta](${t.gitlab.options.server}/sites/beta/-/tree/main)`);

  await t.tick();
  const started = (await t.runs()).map((r) => `${r.project} ${r.ticket}`).sort();
  assert.deepEqual(started, ["wpa WPA-1", "wpb WPB-2"]);
  for (const issue of [forA, forB]) assert.deepEqual(issue.labels.sort(), ["In Progress", "conveyor:running"]);
  assert.deepEqual(forA.assignees, [USERS.alice]);
  assert.equal(forB.assignees, undefined, "a project that names no assignee assigns no one");

  await t.tick();
  await t.approveAll();
  await t.tick();
  assert.deepEqual((await t.runs()).map((r) => r.state), ["delivered", "delivered"]);
  for (const [issue, path, other, n] of [[forA, SITES.wpa, SITES.wpb, 1], [forB, SITES.wpb, SITES.wpa, 2]] as const) {
    const [merge] = t.gitlab.project(path).merges;
    assert.equal(t.gitlab.project(path).merges.length, 1);
    assert.match(merge!.source_branch, new RegExp(`^conveyor/${path === SITES.wpa ? "wpa" : "wpb"}-${n}-`));
    assert.match(merge!.description, new RegExp(`- Ticket: team/retainers#${n}\\n`));
    assert.match(t.gitlab.project(path).sh("log", "-1", "--format=%B", merge!.source_branch), new RegExp(`Ticket team/retainers#${n},`));
    assert.equal(t.gitlab.project(other).sh("branch", "--list", merge!.source_branch), "", "the other site's repository has no such branch");
    assert.match(ours(issue.notes).at(-1)!.body, /^Conveyor opened a merge request: \S+\/sites\/(alpha|beta)\/-\/merge_requests\/100\n/);
    assert.ok(issue.labels.includes("conveyor:review"));
  }
  assert.equal(t.gitlab.project(SITES.wpa).issues.size + t.gitlab.project(SITES.wpb).issues.size, 0);
  assert.equal(t.gitlab.merges.length + t.gitlab.project(TICKETS).merges.length, 0, "no merge request is opened where the tickets are");
  assert.deepEqual(t.warnings, []);
});

test("no line, a line naming no project, and lines naming two get one comment each and no run; a paused project's ticket is left alone", async () => {
  const t = await setup();
  const none = t.issue(1, "Fix the menu", "The menu is broken.");
  const unknown = t.issue(2, "Fix the footer", "Repo: https://127.0.0.1/sites/zeta");
  const several = t.issue(3, "Fix both", "Repo: git@127.0.0.1:sites/alpha.git\nRepo: ssh://git@127.0.0.1:2222/sites/beta.git");
  const paused = t.issue(4, "Fix the paused one", "Repo: https://127.0.0.1/sites/gamma");
  for (let i = 0; i < 3; i++) {
    await t.tick();
    for (const issue of [none, unknown, several]) issue.labels = [...new Set([...issue.labels, "conveyor:ready"])];
  }
  assert.equal((await t.runs()).length, 0);
  assert.equal(t.model.calls.length, 0);
  for (const [issue, why] of [[none, /has no `Repo:` line/], [unknown, /names no site project/], [several, /more than one site project/]] as const) {
    assert.equal(ours(issue.notes).length, 1, issue.title);
    assert.match(ours(issue.notes)[0]!.body, why);
    assert.ok(issue.labels.includes("conveyor:needs-person"));
  }
  assert.deepEqual(paused.notes, []);
  assert.deepEqual(paused.labels, ["conveyor:ready"]);

  // Fixed and labelled again, the ticket starts a run; editing its line during the run changes nothing.
  none.description = `The menu is broken.\nRepo: ${t.gitlab.options.server}/sites/beta`;
  await t.tick();
  assert.deepEqual((await t.runs()).map((r) => `${r.project} ${r.ticket}`), ["wpb WPB-1"]);
  assert.ok(!none.labels.includes("conveyor:needs-person"));
  none.description = "Repo: https://127.0.0.1/sites/alpha";
  await t.tick();
  assert.deepEqual((await t.runs()).map((r) => `${r.project} ${r.ticket} ${r.state}`), ["wpb WPB-1 waiting"]);
});

test("closing a shared ticket cancels its run", async () => {
  const t = await setup({ hangs: true });
  const issue = t.issue(5, "Slugs keep extra spaces as dashes", "Repo: https://127.0.0.1/sites/alpha/");
  await t.tick();
  assert.equal((await t.runs())[0]!.ticket, "WPA-5");
  issue.state = "closed";
  await t.tick();
  await t.tick();
  assert.equal((await t.runs())[0]!.state, "cancelled");
  assert.equal(t.gitlab.project(SITES.wpa).merges.length, 0);
});
