// Intent: the issue-approval piece's done-when, on both played trackers - a waiting
// plan is posted once on its issue and labelled foundry:approval; /foundry approve,
// reject then approve, and answer each deliver; a stranger's approval, an edited
// comment, a stale plan's approval and a late one do nothing; a restart posts and
// applies nothing twice; replay calls no model. The factory, the engine and git are
// the real ones; the tracker and the model are played. Parsing has its own cases.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Engine, loadDefinitions, replay, Scheduler, SqliteJournal, type Project } from "@foundry/kernel";
import { GitHubForge, GitHubTickets, GitLabForge, GitLabTickets, Intake, parseCommand, TicketDeliverer } from "@foundry/trackers";
import { standIn as github } from "./github-stand-in.ts";
import { standIn as gitlab } from "./gitlab-stand-in.ts";
import { approvers, box, git, playedModel, type Play } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

type Login = "alice" | "mallory";
const closers: (() => Promise<unknown>)[] = [];
after(async () => void (await Promise.all(closers.map((close) => close()))));

/** One played tracker, in the same terms for both. */
async function played(kind: "github" | "gitlab", play: Play, approving: string[] | null = ["alice"]) {
  const made = box();
  if (approving) approvers(made, approving);
  git(made.base, "clone", "--quiet", "--bare", made.repo, join(made.base, "pilot.git"));
  const hosted = kind === "github" ? await github(made.base) : await gitlab(made.base);
  closers.push(hosted.close);
  const model = playedModel(play);
  const journal = join(made.data, "journal.sqlite");
  const prefix = kind === "github" ? "GH-" : "GL-";
  const sources = () => (kind === "github"
    ? { source: new GitHubTickets((hosted as Awaited<ReturnType<typeof github>>).options), forge: new GitHubForge((hosted as Awaited<ReturnType<typeof github>>).options) }
    : { source: new GitLabTickets((hosted as Awaited<ReturnType<typeof gitlab>>).options), forge: new GitLabForge((hosted as Awaited<ReturnType<typeof gitlab>>).options) });
  const issue = hosted.issue(7, "Slugs keep extra spaces as dashes", "slug() should trim.");
  const people = {
    labels: () => issue.labels.slice().sort(),
    say: (login: Login, body: string, options?: { at?: number; edited?: boolean }) => (hosted as any).say(issue, login, body, options),
    /** What Foundry itself wrote on the issue. */
    ours: () => ("comments" in issue ? issue.comments : issue.notes).filter((c: any) => c.body.includes("<!-- foundry-")).map((c: any) => c.body as string),
    /** The plan the newest question names. */
    plan: () => /\/foundry approve ([0-9a-f]{10})/.exec(people.ours().at(-1)!)?.[1]!,
  };
  const start = () => {
    const engine = new Engine({
      store: new SqliteJournal(journal), dataDir: made.data,
      backends: { agent: model.backend, deliver: new TicketDeliverer(() => sources().forge) },
    });
    const scheduler = new Scheduler(engine);
    const warnings: string[] = [];
    const intake = new Intake({
      engine, scheduler, root: made.factory,
      tracker: (p: Project) => (p.id === "pilot" ? { ...sources(), label: "foundry:ready" } : null),
      owns: (id) => id.startsWith(prefix),
      warn: (message) => void warnings.push(message),
    });
    const runs = () => engine.store.runs();
    const once = async () => {
      await intake.tick();
      const deadline = Date.now() + 30_000;
      while (!(await runs()).every((r) => r.state !== "queued" && r.state !== "running")) {
        assert.ok(Date.now() < deadline, "timed out");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      for (const run of await runs()) await scheduler.settled(run.runId);
    };
    /** A poll applies what people wrote and runs on to the next gate; the next poll tells the issue about it. */
    const tick = async () => {
      await once();
      await once();
    };
    const events = async () => engine.store.events((await runs())[0]!.runId);
    return { engine, tick, runs, events, warnings };
  };
  return { ...people, issue, made, model, start, pulls: () => (kind === "github" ? (hosted as any).pulls : (hosted as any).merges).length as number };
}

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("a waiting plan is posted once and labelled; approving it names the plan and delivers", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      assert.deepEqual(t.labels(), ["foundry:approval"]);
      const [question] = t.ours();
      assert.match(question!, /^Foundry needs the plan approved\.\n\nApprove the plan for (GH|GL)-7, Slugs keep extra spaces as dashes\?\nTrim the title and join words with one dash\.\n\n- Approve: `\/foundry approve [0-9a-f]{10}`\n- Reject, with the reason: `\/foundry reject <reason>`\n/);
      assert.match(question!, /<details><summary>For agents<\/summary>[\s\S]*Steps: \["Change slug\(\)","Add a test"\]/);

      // Polling again, and a restarted process, post nothing new.
      await run.tick();
      await t.start().tick();
      assert.equal(t.ours().length, 1);

      t.say("alice", `/foundry approve ${t.plan()}`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.equal(t.pulls(), 1);
      assert.deepEqual(t.labels(), ["foundry:review"]);
      assert.deepEqual(run.warnings, []);

      const calls = t.model.calls.length;
      assert.deepEqual((await replay(run.engine, (await run.runs())[0]!.runId)).difference, null);
      assert.equal(t.model.calls.length, calls, "replay called the model");
    });

    test("a rejection sends its reason to the planner; the old plan's approval cannot approve the new one", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      const first = t.plan();
      t.say("alice", "/foundry reject Also cover tabs.\nAnd say so in the tests.");
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      assert.equal(t.ours().length, 2, "the new plan is posted on its own");
      assert.notEqual(t.plan(), first);
      assert.match(t.ours()[1]!, /Plan again, given: Also cover tabs\.\nAnd say so in the tests\./);
      assert.deepEqual(t.labels(), ["foundry:approval"]);

      // Written after the new plan opened, but for the old one.
      t.say("alice", `/foundry approve ${first}`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      t.say("alice", `/foundry approve ${t.plan()}`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.deepEqual(t.model.calls.map((c) => c.agent), ["planner", "replanner", "implementer", "reviewer"]);
      const commands = (await run.events()).filter((e) => e.type === "ticket.command").map((e) => [e.payload.command, e.payload.outcome, e.payload.reason]);
      assert.deepEqual(commands, [["reject", "applied", undefined], ["approve", "ignored", "it names another plan"], ["approve", "applied", undefined]]);
    });

    test("a third rejection needs a person, and says so on the issue", async () => {
      const t = await played(kind, {});
      const run = t.start();
      for (const reason of ["one", "two", "three"]) {
        await run.tick();
        t.say("alice", `/foundry reject ${reason}`);
      }
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "needs_person");
      assert.deepEqual(t.labels(), ["foundry:needs-person"]);
      assert.deepEqual(t.model.calls.map((c) => c.agent), ["planner", "replanner", "replanner"]);
    });

    test("a plan's question waits for /foundry answer, then goes on to approval", async () => {
      const t = await played(kind, { needsInput: "Dash or underscore?" });
      const run = t.start();
      await run.tick();
      assert.match(t.ours()[0]!, /^Foundry has a question\.\n\n[^\n]*\nDash or underscore\?\n\n- Answer: `\/foundry answer <text>`/);
      assert.deepEqual(t.labels(), ["foundry:approval"]);
      t.say("alice", "/foundry answer Dash.");
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      assert.equal(t.ours().length, 2);
      assert.match(t.ours()[1]!, /Plan again, given: Dash\./);
      t.say("alice", `/foundry approve ${t.plan()}`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.deepEqual(t.model.calls.map((c) => c.agent), ["planner", "refiner", "implementer", "reviewer"]);
    });

    test("an answer from the CLI or MCP wins when it comes first; a later comment does nothing", async () => {
      const t = await played(kind, { needsInput: "Dash or underscore?" });
      const run = t.start();
      await run.tick();
      const [row] = await run.runs();
      await run.engine.answerGate(row!.runId, "clarify", "answer", "Dash, by CLI.");
      t.say("alice", "/foundry answer Underscore.");
      await run.tick();
      assert.match(t.model.calls.at(-1)!.input.inputs.clarify.comment, /^Dash, by CLI\.$/);
      assert.equal((await run.events()).filter((e) => e.type === "gate.answered").length, 1);
    });

    test("a stranger, an edited comment and a late one do nothing", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      const plan = t.plan();
      const gate = (await run.engine.store.gates((await run.runs())[0]!.runId))[0]!;
      t.say("mallory", `/foundry approve ${plan}`);
      t.say("mallory", "/foundry cancel");
      t.say("alice", `/foundry approve ${plan}`, { edited: true });
      t.say("alice", `/foundry approve ${plan}`, { at: gate.expiresAt + 5_000 });
      t.say("alice", `Please do /foundry approve ${plan}`);
      t.say("alice", `> /foundry approve ${plan}`);
      await run.tick();
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      assert.equal((await run.events()).filter((e) => e.type === "gate.answered").length, 0);
      assert.deepEqual(t.labels(), ["foundry:approval"]);
      assert.equal(t.pulls(), 0);
    });

    test("a comment that predates the plan does nothing, and cancel stops the run", async () => {
      const t = await played(kind, {});
      const run = t.start();
      // Written an hour before the plan was asked: it cannot name a plan that did not exist, and it is too old for any gate.
      t.say("alice", "/foundry reject Too early.", { at: Date.now() - 3_600_000 });
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      assert.deepEqual(t.model.calls.map((c) => c.agent), ["planner"]);
      t.say("alice", "/foundry cancel");
      await run.tick();
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "cancelled");
      assert.deepEqual(t.labels(), []);
      assert.equal(t.pulls(), 0);
    });

    test("a restart applies a command once", async () => {
      const t = await played(kind, {});
      const first = t.start();
      await first.tick();
      t.say("alice", "/foundry reject Again.");
      await first.tick();
      const second = t.start();
      await second.tick();
      await second.tick();
      assert.equal((await second.events()).filter((e) => e.type === "ticket.command").length, 1);
      assert.equal((await second.events()).filter((e) => e.type === "gate.answered").length, 1);
      assert.deepEqual(t.model.calls.map((c) => c.agent), ["planner", "replanner"]);
      assert.equal(t.ours().length, 2);
    });

    test("with no approvers only the CLI and MCP can answer, and the comment says so", async () => {
      const t = await played(kind, {}, null);
      const run = t.start();
      await run.tick();
      assert.match(t.ours()[0]!, /- Answer with the CLI or MCP/);
      assert.ok(!t.ours()[0]!.includes("`/foundry approve"));
      const [row] = await run.runs();
      t.say("alice", `/foundry approve 0123456789`);
      t.say("alice", `/foundry cancel`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      await run.engine.answerGate(row!.runId, "approve", "approve");
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
    });
  });
}

test("a command is the first line of a comment, and says what it needs", () => {
  assert.deepEqual(parseCommand("/foundry approve 0123456789"), { name: "approve", plan: "0123456789" });
  assert.deepEqual(parseCommand("/foundry reject too risky\nsee the tests"), { name: "reject", reason: "too risky\nsee the tests" });
  assert.deepEqual(parseCommand("/foundry answer  Dash. "), { name: "answer", text: "Dash." });
  assert.deepEqual(parseCommand("/foundry cancel"), { name: "cancel" });
  for (const body of ["/foundry approve", "/foundry approve latest", "/foundry reject", "/foundry cancel now", "/foundry go", "Thanks\n/foundry cancel", "> /foundry cancel", "foundry cancel"]) {
    assert.equal(parseCommand(body), null, body);
  }
});
