// Intent: the captain's answers for Foundry's third round, piece "make approval easy and never lose a command", on both
// played trackers. (1) With approval "thumbs-up" an approver's thumbs-up on Foundry's own comment for the open gate
// approves that plan; a stranger's, a late, an edited-comment or an older plan's reaction approves nothing; "plain-words"
// adds a short fixed list of whole-comment phrases. (2) A refused read of the checks stops neither a revision nor the
// conflict notice, and a command that cannot start is answered once and can be used again, never started twice.
// (3) Errors on one ticket show in the health line. (4) On GitLab a thumbs-up in any skin tone approves too: a real one
// from a phone (Registry issue 302, recorded as thumbsup_tone1) was ignored in silence. The factory, engine, git and gates are real; tracker and model played.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { healthLine, replay } from "@foundry/kernel";
import { isPlainApproval } from "@foundry/trackers";
import { played } from "./harness.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const DEFAULT_SLUG = 'export function slug(title = "") {\n  return title.toLowerCase().replaceAll(" ", "-");\n}\n';
const states = async (run: { runs: () => Promise<{ state: string }[]> }) => (await run.runs()).map((r) => r.state);
const applied = (events: { type: string; payload: any }[]) =>
  events.filter((e) => e.type === "ticket.command" && e.payload.outcome === "applied").map((e) => [e.payload.command, e.payload.via]);

test("plain approval phrases are whole comments, matched in code", () => {
  for (const yes of ["Plan approved", "  plan approved.\n", "LGTM!", "Looks  good to me"]) assert.equal(isPlainApproval(yes), true, yes);
  for (const no of ["Plan approved, but change step 2", "I think the plan approved", "please do not approve", "plan"]) assert.equal(isPlainApproval(no), false, no);
});

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    // Found on the real server (Registry issue 211): the approval's `allow:` line was dropped, so a plan that edits
    // a protected file stopped at the gate on every run.
    test("the lines after /foundry approve go with the approval, so its allow line can allow a protected path", async () => {
      const t = await played(kind, {}, ["alice"]);
      const run = t.start();
      await run.tick();
      t.say("alice", `/foundry approve ${t.plan()}\nallow: LICENSE`);
      await run.tick();
      const approved = (await run.events()).find((e) => e.type === "step.finished" && e.step === "approve");
      assert.equal((approved!.payload as any).output.comment, "allow: LICENSE");
    });

    test("an approver's thumbs-up on the open plan's comment approves it, once, and replay calls no model", async () => {
      const t = await played(kind, {}, ["alice"], "thumbs-up");
      const run = t.start();
      await run.tick();
      assert.match(t.ours().at(-1)!, /react with 👍 to this plan's comment/);
      t.react("alice");
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(applied(await run.events()), [["approve", "thumbs-up"]]);
      // A restart reads the same reaction again and applies nothing twice.
      const again = t.start();
      await again.tick();
      assert.deepEqual(applied(await again.events()), [["approve", "thumbs-up"]]);
      const calls = t.model.calls.length;
      assert.deepEqual((await replay(run.engine, (await run.runs())[0]!.runId)).difference, null);
      assert.equal(t.model.calls.length, calls, "replay called the model");
    });

    test("a stranger's, a late, a wrong-emoji, an edited-comment and an older plan's reaction approve nothing", async () => {
      const t = await played(kind, {}, ["alice"], "thumbs-up");
      const run = t.start();
      await run.tick();
      const first = /Plan: ([0-9a-f]{10})/.exec(t.ours().at(-1)!)![1]!;
      t.react("mallory");
      t.react("bob");
      t.react("alice", { content: "heart", at: Date.now() });
      t.react("alice", { at: Date.now() - 3_600_000 });
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"], "none of these approves");
      // An edited comment no longer counts, whoever reacted.
      t.editOurs();
      t.react("alice");
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.deepEqual(applied(await run.events()), []);
      // A new plan is a new comment: a reaction on the first one approves nothing.
      t.say("alice", "/foundry reject try again");
      await run.tick();
      assert.notEqual(/Plan: ([0-9a-f]{10})/.exec(t.ours().at(-1)!)![1], first);
      t.react("alice", { holds: `Plan: ${first}` });
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"], "the older plan's comment approves nothing");
      t.react("alice");
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
    });

    test("with plain words, 'Plan approved' approves the open plan; a stranger's, a longer comment and thumbs-up form do not", async () => {
      const t = await played(kind, {}, ["alice"], "plain-words");
      const run = t.start();
      await run.tick();
      assert.match(t.ours().at(-1)!, /write the comment `Plan approved`/);
      t.say("mallory", "Plan approved");
      t.say("alice", "Plan approved, but also rename it");
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      t.say("alice", "Plan approved.");
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(applied(await run.events()), [["approve", undefined]]);

      const u = await played(kind, {}, ["alice"], "thumbs-up");
      const second = u.start();
      await second.tick();
      u.say("alice", "Plan approved");
      await second.tick();
      assert.deepEqual(await states(second), ["waiting"], "thumbs-up form takes no phrases");
    });

    test("a refused read of checks starts the revision, tells the conflict, says so, and shows on the health line", async () => {
      const t = await played(kind, { revises: [DEFAULT_SLUG.replace("title = \"\"", "title")] });
      const run = t.start();
      await run.tick();
      t.say("alice", `/foundry approve ${t.plan()}`);
      await run.tick();
      t.hosted.state.refuseChecks = true;
      t.pushAs("main", { "src/slug.js": DEFAULT_SLUG }, "fix: default");
      await run.tick();
      assert.ok(t.ours().some((c) => c.includes("conflicts with")), "the conflict notice is not skipped");
      assert.match(run.health()[0]!.tickets![0]!.error, /checks of \S+ could not be read/);
      assert.match(healthLine({ queued: 0, running: 0, waiting: 0 }, { pid: 1, writtenAt: 0, polls: run.health(), diskBytes: null }, Date.now()), /; pilot G[HL]-7: the checks of \S+ could not be read/);
      t.say("alice", "/foundry revise");
      await run.tick();
      const revisions = (await run.runs()).filter((r) => r.workflow.startsWith("revise"));
      assert.equal(revisions.length, 1);
      const body: string = t.model.calls.find((c) => c.agent === "reviser")!.input.ticket.body;
      assert.match(body, /The failed checks could not be read/);
      assert.match(t.ours().at(-1)!, /could not read the failed checks/);
      // Restarting starts nothing twice.
      await t.start().tick();
      assert.equal((await run.runs()).filter((r) => r.workflow.startsWith("revise")).length, 1);
    });

    test("a command that cannot start gets one reply, stays usable, and starts once when it can", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      t.say("alice", `/foundry approve ${t.plan()}`);
      await run.tick();
      t.hosted.state.refuseThreads = true;
      t.say("alice", "/foundry revise");
      for (let i = 0; i < 3; i++) await run.tick();
      const replies = () => t.ours().filter((c) => c.includes("could not start that revision"));
      assert.equal(replies().length, 1, "one reply, however often it is tried");
      assert.equal((await run.runs()).filter((r) => r.workflow.startsWith("revise")).length, 0);
      assert.deepEqual(applied(await run.events()).filter(([c]) => c === "revise"), []);
      assert.match(run.health()[0]!.tickets![0]!.error, /\/foundry revise could not start/);
      t.hosted.state.refuseThreads = false;
      await run.tick();
      await t.start().tick();
      assert.equal((await run.runs()).filter((r) => r.workflow.startsWith("revise")).length, 1);
      assert.deepEqual(applied(await run.events()).filter(([c]) => c === "revise").length, 1);
      assert.deepEqual(run.health()[0]!.tickets, []);
    });
  });
}

describe("on gitlab, which names a thumbs-up by its skin tone", () => {
  for (const tone of ["thumbsup_tone1", "thumbsup_tone2", "thumbsup_tone3", "thumbsup_tone4", "thumbsup_tone5"]) {
    test(`an approver's ${tone} approves the open plan`, async () => {
      const t = await played("gitlab", {}, ["alice"], "thumbs-up");
      const run = t.start();
      await run.tick();
      t.react("alice", { content: tone });
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(applied(await run.events()), [["approve", "thumbs-up"]]);
    });
  }
});
