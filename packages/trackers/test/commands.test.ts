// Intent: the issue-approval piece's done-when, on both played trackers - a waiting
// plan is posted once on its issue and labelled conveyor:approval; /convey approve,
// reject then approve, and answer each deliver; a stranger's approval, an edited
// comment, a stale plan's approval and a late one do nothing; a restart posts and
// applies nothing twice; replay calls no model. The factory, the engine and git are
// the real ones; the tracker and the model are played. Parsing has its own cases.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { replay } from "@conveyor/kernel";
import { parseCommand } from "@conveyor/trackers";
import { played } from "./harness.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("a waiting plan is posted once and labelled; approving it names the plan and delivers", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      assert.deepEqual(t.labels(), ["conveyor:approval"]);
      const [question] = t.ours();
      assert.match(question!, /^Conveyor needs the plan approved\.\n\nApprove the plan for (GH|GL)-7, Slugs keep extra spaces as dashes\?\nTrim the title and join words with one dash\.\n\nThe change will be based on `main` and delivered to it\.\n\n- Approve: `\/convey approve [0-9a-f]{10}`\n- Reject, with the reason: `\/convey reject <reason>`\n/);
      assert.match(question!, /<details><summary>For agents<\/summary>[\s\S]*Steps: \["Change slug\(\)","Add a test"\]/);

      // Polling again, and a restarted process, post nothing new.
      await run.tick();
      await t.start().tick();
      assert.equal(t.ours().length, 1);

      t.say("alice", `/convey approve ${t.plan()}`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.equal(t.pulls(), 1);
      assert.deepEqual(t.labels(), ["conveyor:review"]);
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
      t.say("alice", "/convey reject Also cover tabs.\nAnd say so in the tests.");
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      assert.equal(t.ours().length, 2, "the new plan is posted on its own");
      assert.notEqual(t.plan(), first);
      assert.match(t.ours()[1]!, /Plan again, given: Also cover tabs\.\nAnd say so in the tests\./);
      assert.deepEqual(t.labels(), ["conveyor:approval"]);

      // Written after the new plan opened, but for the old one.
      t.say("alice", `/convey approve ${first}`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      t.say("alice", `/convey approve ${t.plan()}`);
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
        t.say("alice", `/convey reject ${reason}`);
      }
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "needs_person");
      assert.deepEqual(t.labels(), ["conveyor:needs-person"]);
      assert.deepEqual(t.model.calls.map((c) => c.agent), ["planner", "replanner", "replanner"]);
    });

    // Intent: a run over its change-size limit "stops early and says the ticket is too big".
    test("a ticket too big for one change says so on the issue, with no plan to approve", async () => {
      const t = await played(kind, { planTooBig: { files: 25, lines: 1391, why: "Split off paste and drop." } });
      const run = t.start();
      await run.tick();
      assert.deepEqual(t.labels(), ["conveyor:needs-person"]);
      assert.equal(t.ours().length, 1);
      assert.match(t.ours()[0]!.split("<details>")[0]!, /Nothing was delivered\.\n\n\*\*What happened\*\*\n\n- "plan" found the whole work too big for one change\.\n- It is about 1391 lines in 25 files, and one change may hold 1000 lines in 30 files\.\n\n\*\*Possible fix\*\*\n\n- Split the ticket into smaller tickets.*\n- Or raise the project's `maxLines` and `maxFiles`/);
    });

    // Intent: a plan that names packages the offline run cannot install "stops at planning and says which packages are missing".
    test("a plan that needs packages no lockfile holds says which on the issue, with no plan to approve", async () => {
      const t = await played(kind, { planMissing: ["@fontsource/instrument-sans", "@fontsource/instrument-serif"] });
      const run = t.start();
      await run.tick();
      assert.deepEqual(t.labels(), ["conveyor:needs-person"]);
      assert.equal(t.ours().length, 1);
      assert.match(t.ours()[0]!.split("<details>")[0]!, /\*\*What happened\*\*\n\n- "plan" found the change needs packages no lockfile holds: @fontsource\/instrument-sans, @fontsource\/instrument-serif\.\n.*\n\n\*\*Possible fix\*\*\n\n- Add those packages to the project's dependencies and lockfile on the target branch\./);
    });

    test("a plan's question waits for /convey answer, then goes on to approval", async () => {
      const t = await played(kind, { needsInput: "Dash or underscore?" });
      const run = t.start();
      await run.tick();
      assert.match(t.ours()[0]!, /^Conveyor has a question\.\n\n[^\n]*\nDash or underscore\?\n\n- Answer: `\/convey answer <text>`/);
      assert.deepEqual(t.labels(), ["conveyor:approval"]);
      t.say("alice", "/convey answer Dash.");
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      assert.equal(t.ours().length, 2);
      assert.match(t.ours()[1]!, /Plan again, given: Dash\./);
      t.say("alice", `/convey approve ${t.plan()}`);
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
      t.say("alice", "/convey answer Underscore.");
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
      t.say("mallory", `/convey approve ${plan}`);
      t.say("mallory", "/convey cancel");
      t.say("alice", `/convey approve ${plan}`, { edited: true });
      t.say("alice", `/convey approve ${plan}`, { at: gate.expiresAt + 5_000 });
      t.say("alice", `Please do /convey approve ${plan}`);
      t.say("alice", `> /convey approve ${plan}`);
      await run.tick();
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      assert.equal((await run.events()).filter((e) => e.type === "gate.answered").length, 0);
      assert.deepEqual(t.labels(), ["conveyor:approval"]);
      assert.equal(t.pulls(), 0);
    });

    // Intent: the first real run. Its owner wrote "Plan approved" on the waiting plan, and nothing told them it did nothing.
    test("a comment that answers nothing gets a reply with the command to use", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      const plan = t.plan();
      t.say("mallory", "Plan approved");
      await run.tick();
      assert.equal(t.ours().length, 1, "a stranger is not answered");

      t.say("alice", "Plan approved");
      await run.tick();
      assert.equal(t.ours().length, 2);
      assert.ok(t.ours()[1]!.startsWith(
        `Conveyor acts on commands only, so that comment changed nothing. The plan still waits for approval.\n\n- Approve: \`/convey approve ${plan}\`\n`));
      assert.equal((await run.runs())[0]!.state, "waiting", "words approve nothing");

      // Talk goes on unanswered, after a restart too. A command gone wrong is answered each time.
      t.say("alice", "Thanks, looking now.");
      await run.tick();
      await t.start().tick();
      assert.equal(t.ours().length, 2);
      t.say("alice", "/convey approve");
      await run.tick();
      assert.match(t.ours()[2]!, /^Conveyor could not read that command\. /);
      t.say("alice", "/convey approve 0123456789");
      await run.tick();
      assert.match(t.ours()[3]!, /^That approval names another plan\. /);
      t.say("alice", "/convey answer Yes.");
      await run.tick();
      assert.match(t.ours()[4]!, /^`\/convey answer` does not answer this\. /);
      assert.equal(t.ours().length, 5);

      // Words beside the command that answers are left alone.
      t.say("alice", "Looks right.");
      t.say("alice", `/convey approve ${plan}`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.equal(t.ours().length, 6, "the last is the delivery");
    });

    test("a comment that predates the plan does nothing, and cancel stops the run", async () => {
      const t = await played(kind, {});
      const run = t.start();
      // Written an hour before the plan was asked: it cannot name a plan that did not exist, and it is too old for any gate.
      t.say("alice", "/convey reject Too early.", { at: Date.now() - 3_600_000 });
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      assert.deepEqual(t.model.calls.map((c) => c.agent), ["planner"]);
      t.say("alice", "/convey cancel");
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
      t.say("alice", "/convey reject Again.");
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
      assert.ok(!t.ours()[0]!.includes("`/convey approve"));
      const [row] = await run.runs();
      t.say("alice", `/convey approve 0123456789`);
      t.say("alice", `/convey cancel`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");
      await run.engine.answerGate(row!.runId, "approve", "approve");
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
    });
  });
}

test("a command is the first line of a comment, and says what it needs", () => {
  assert.deepEqual(parseCommand("/convey approve 0123456789"), { name: "approve", plan: "0123456789" });
  assert.deepEqual(parseCommand("/convey reject too risky\nsee the tests"), { name: "reject", reason: "too risky\nsee the tests" });
  assert.deepEqual(parseCommand("/convey answer  Dash. "), { name: "answer", text: "Dash." });
  assert.deepEqual(parseCommand("/convey cancel"), { name: "cancel" });
  for (const body of ["/convey approve", "/convey approve latest", "/convey reject", "/convey cancel now", "/convey go", "Thanks\n/convey cancel", "> /convey cancel", "convey cancel"]) {
    assert.equal(parseCommand(body), null, body);
  }
});
