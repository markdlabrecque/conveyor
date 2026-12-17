// Intent: FOUN-39 piece "fast-lane", on both played trackers. A label (foundry:no-plan-review) added by an approver, by the
// tracker's own id, before the plan was ready lets the plan go on without waiting; the plan is still posted and says how to
// stop it, and the journal records the approval as given by the label and by whom. Added by a stranger, or with no
// approvers listed, or after the plan was ready, it does nothing and the comment says so. It never skips a question, a plan
// that lists a protected file, a protected file found later, or a replan after a rejection. A restart changes nothing, and
// replay calls no model. The factory, engine, git and gates are real; tracker and model are played.
// Intent: FOUN-119 - a decision made in the poll that finds the plan's gate is in the plan's comment, also when the gate opened
// during that poll; one made after the comment is told on the ticket, once.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { replay, stats } from "@foundry/kernel";
import { GitHubTickets, GitLabTickets } from "@foundry/trackers";
import { played } from "./harness.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const LABEL = "foundry:no-plan-review";
/** The tracker keeps whole seconds, so a label put on with the ticket is from well before the plan. */
const early = () => Date.now() - 5000;
const states = async (run: { runs: () => Promise<{ state: string }[]> }) => (await run.runs()).map((r) => r.state);
const agents = (t: { model: { calls: { agent: string }[] } }) => t.model.calls.map((c) => c.agent);
const open = (comment: string) => comment.split("<details>")[0]!;
const mentions = (t: { ours: () => string[] }, words: RegExp) => t.ours().filter((c) => words.test(open(c))).length;
const approvals = (events: { type: string; payload: any }[]) =>
  events.filter((e) => e.type === "ticket.command" && e.payload.outcome === "applied").map((e) => [e.payload.command, e.payload.via ?? null]);

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("an approver's label delivers with no wait, the plan is posted with how to stop it, the journal says who; replay calls no model", async () => {
      const t = await played(kind, {}, ["alice"]);
      t.label("alice", LABEL, early());
      const run = t.start();
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(agents(t), ["planner", "implementer", "reviewer"]);
      const plan = t.ours().find((c) => /goes on without waiting/.test(c))!;
      assert.match(open(plan), /\/foundry cancel/);
      assert.match(open(plan), /Trim the title/);
      assert.deepEqual(approvals(await run.events()), [["approve", "label"]]);
      const given = (await run.events()).find((e) => e.type === "ticket.command")!.payload as any;
      assert.equal(given.label, LABEL);
      assert.equal(given.author, String(kind === "github" ? 11 : 2), "by the tracker's id of alice");
      const calls = t.model.calls.length;
      assert.deepEqual((await replay(run.engine, (await run.runs())[0]!.runId)).difference, null);
      assert.equal(t.model.calls.length, calls, "replay called the model");
      const row = (await stats(run.engine.store, ["approval"])).runs;
      assert.deepEqual(row.map((r) => r.group.approval), ["label"]);
    });

    test("a gate that opens while the poll is under way is decided before the plan's comment", async (context) => {
      let release = () => {};
      const planning = new Promise<void>((resolve) => void (release = resolve));
      const t = await played(kind, { before: (agent) => (agent === "planner" ? planning : undefined) }, ["alice"]);
      t.label("alice", LABEL, early());
      const run = t.start();
      await run.poll();
      const { runId } = (await run.runs())[0]!;
      // The next poll has looked for the gate and found none when it reads the comments: the plan is ready then.
      const source = (kind === "github" ? GitHubTickets : GitLabTickets).prototype;
      const read = source.comments;
      context.mock.method(source, "comments", async function (this: typeof source, id: string) {
        release();
        while (!(await run.engine.store.gates(runId)).length) await new Promise((resolve) => setTimeout(resolve, 20));
        return read.call(this, id);
      });
      await run.poll();
      context.mock.restoreAll();
      assert.match(open(t.ours()[0]!), /goes on without waiting/);
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.equal(t.ours().length, 2, "the plan, and the end");
    });

    test("an approver's label that shows only after the plan's comment is announced, once", async () => {
      const t = await played(kind, {}, ["alice"]);
      const labeled = early();
      const run = t.start();
      await run.tick();
      assert.match(open(t.ours()[0]!), /plan approved/i);
      // The tracker shows the label late: it was put on before the plan was ready.
      t.label("alice", LABEL, labeled);
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.equal(mentions(t, /goes on without waiting.*@alice/), 1);
      assert.match(open(t.ours()[1]!), /\/foundry cancel/);
      assert.equal(t.ours().length, 3, "the plan, the decision, and the end");
    });

    test("a restart changes nothing: no second comment, no second approval, no second run", async () => {
      const t = await played(kind, {}, ["alice"]);
      t.label("alice", LABEL, early());
      const first = t.start();
      await first.tick();
      await first.tick();
      const comments = t.ours().length;
      assert.equal(comments, 2, "the plan, and the end");
      const again = t.start();
      await again.tick();
      await again.tick();
      assert.equal(t.ours().length, comments);
      assert.equal((await again.runs()).length, 1);
      assert.deepEqual(approvals(await again.events()), [["approve", "label"]]);
    });

    test("a stranger's label waits, says once that it did nothing, and a person's approval is counted apart", async () => {
      const t = await played(kind, {}, ["alice"], "thumbs-up");
      t.label("mallory", LABEL, early());
      const run = t.start();
      await run.tick();
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.equal(mentions(t, /does not apply: it was added by someone who is not an approver/), 1);
      t.react("alice");
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(approvals(await run.events()), [["approve", "thumbs-up"]]);
      const rows = (await stats(run.engine.store, ["approval"])).runs;
      assert.deepEqual(rows.map((r) => r.group.approval), ["person"]);
    });

    test("with no approvers listed the label does nothing and the comment says so", async () => {
      const t = await played(kind, {}, null);
      t.label("alice", LABEL, early());
      const run = t.start();
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.equal(mentions(t, /names no approvers, so the label has no effect/), 1);
    });

    test("a label added after the plan was ready does not count", async () => {
      const t = await played(kind, {}, ["alice"]);
      const run = t.start();
      await run.tick();
      t.label("alice", LABEL, Date.now() + 5_000);
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      await t.start().tick();
      assert.equal(mentions(t, /does not apply: it was added after the plan was ready/), 1);
      assert.equal(t.ours().length, 2, "the plan, and the decision");
    });

    test("a plan that lists a protected file still asks, and says the label does not apply", async () => {
      const t = await played(kind, { planFiles: ["src/slug.js", "LICENSE"], alsoWrites: [{ LICENSE: "MIT\n" }] }, ["alice"], "thumbs-up");
      t.label("alice", LABEL, early());
      const run = t.start();
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.equal(mentions(t, /does not apply: this plan lists protected files \(LICENSE\)/), 1);
      assert.deepEqual(approvals(await run.events()), []);
    });

    test("a protected file found later still asks", async () => {
      const t = await played(kind, { alsoWrites: [{ LICENSE: "MIT\n" }] }, ["alice"], "thumbs-up");
      t.label("alice", LABEL, early());
      const run = t.start();
      await run.tick();
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.equal(mentions(t, /protected files the plan did not list/), 1);
      assert.deepEqual(agents(t), ["planner", "implementer"], "the plan went on; the fixer did not run");
      t.react("alice");
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
    });

    test("a question from the planner still asks, and the plan that follows it still waits", async () => {
      const t = await played(kind, { needsInput: "Dash or underscore?" }, ["alice"]);
      t.label("alice", LABEL, early());
      const run = t.start();
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.match(open(t.ours().at(-1)!), /has a question/);
      t.say("alice", "/foundry answer Dash.");
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.match(open(t.ours().at(-1)!), /plan approved/i);
      assert.match(open(t.ours().at(-1)!), /does not apply: the planner asked a question/);
      assert.deepEqual(approvals(await run.events()), [["answer", null]]);
    });

    test("a replan after a rejection still asks", async () => {
      const t = await played(kind, {}, ["alice"]);
      const run = t.start();
      await run.tick();
      // The label comes after the first plan was ready, and the second plan is a second later still: it is on time, and still asks.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      t.label("alice", LABEL);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      t.say("alice", "/foundry reject use underscores");
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.equal(mentions(t, /does not apply: this plan follows a rejection/), 1);
      assert.deepEqual(agents(t), ["planner", "replanner"]);
      assert.deepEqual(approvals(await run.events()), [["reject", null]]);
    });
  });
}
