// Intent: FOUN-39 piece "protected-first", on both played trackers. (1) A plan that lists a protected file shows it in the
// open part of its comment, found by code. (2) A thumbs-up or the approve command allows exactly the listed files, recorded
// in the journal with the approval, and the run delivers with no fix round; a stranger's reaction allows nothing; with
// protectedOk "typed" the comment gives the line to copy and a thumbs-up gets one reply and starts nothing. (3) A protected
// file the plan did not list stops the run to ask an approver, naming the files, and spends no fix round: yes allows them,
// no sends the fixer to undo them. (4) Foundry's approve command is not given to the agents in ticket.comments.
// Replay calls no model. The factory, engine, git and gates are real; tracker and model are played.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { hashOf, replay } from "@foundry/kernel";
import { isFoundryCommand } from "@foundry/trackers";
import { played } from "./harness.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const states = async (run: { runs: () => Promise<{ state: string }[]> }) => (await run.runs()).map((r) => r.state);
const agents = (t: { model: { calls: { agent: string }[] } }) => t.model.calls.map((c) => c.agent);
const open = (comment: string) => comment.split("<details>")[0]!;
const applied = (events: { type: string; payload: any }[]) =>
  events.filter((e) => e.type === "ticket.command" && e.payload.outcome === "applied").map((e) => [e.payload.command, e.payload.via ?? null, e.payload.allowed ?? null]);
const LISTED = { planFiles: ["src/slug.js", "LICENSE"], alsoWrites: [{ LICENSE: "MIT\n" }] };

test("only approve, cancel and revise commands are Foundry's own, and are kept from the agents", () => {
  for (const yes of ["/foundry approve abcdef1234\nallow: LICENSE", "  /foundry cancel", "/foundry revise change it"]) assert.equal(isFoundryCommand(yes), true, yes);
  for (const no of ["please /foundry approve", "/foundry reject too big", "/foundry answer yes", "tabs, not spaces"]) assert.equal(isFoundryCommand(no), false, no);
});

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("a plan that lists a protected file shows it, and a thumbs-up allows exactly it with no fix round; replay calls no model", async () => {
      const t = await played(kind, LISTED, ["alice"], "thumbs-up");
      const run = t.start();
      await run.tick();
      const plan = t.ours().at(-1)!;
      assert.match(open(plan), /Protected files this plan lists: `LICENSE`\./, "src/slug.js is not protected, so it is not listed");
      assert.match(open(plan), /allows exactly these files/);
      t.react("mallory");
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"], "a stranger's reaction allows nothing");
      t.react("alice");
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(agents(t), ["planner", "implementer", "reviewer"], "no fixer ran");
      assert.deepEqual(applied(await run.events()), [["approve", "thumbs-up", ["LICENSE"]]]);
      const answered = (await run.events()).find((e) => e.type === "gate.answered")!;
      assert.equal((answered.payload as any).comment, "allow: LICENSE");
      const calls = t.model.calls.length;
      assert.deepEqual((await replay(run.engine, (await run.runs())[0]!.runId)).difference, null);
      assert.equal(t.model.calls.length, calls, "replay called the model");
    });

    test("a run recorded before agents were given the allowed files replays the same; any other change names the version needed", async () => {
      const t = await played(kind, LISTED, ["alice"], "thumbs-up");
      const run = t.start();
      await run.tick();
      t.react("alice");
      await run.tick();
      const { runId } = (await run.runs())[0]!;
      const events = await run.engine.store.events(runId);
      const given = events.filter((e) => e.type === "step.started" && "allowedProtected" in e.payload.input).map((e) => e.step);
      assert.deepEqual(given, ["implement", "review"]);
      // The journal as it would read had each step's input been built the way `edit` leaves it.
      const recorded = (edit: (input: any) => void) => {
        run.engine.store.events = async () => structuredClone(events).map((e) => {
          if (e.type !== "step.started") return e;
          edit(e.payload.input);
          return { ...e, payload: { ...e.payload, inputHash: hashOf(e.payload.input) } };
        });
        return replay(run.engine, runId);
      };
      const older = await recorded((input) => void delete input.allowedProtected);
      assert.deepEqual(older.difference, null);
      assert.equal(older.recordedByAnother, undefined);
      const other = await recorded((input) => void (input.allowedProtected &&= ["CLAUDE.md"]));
      assert.deepEqual([other.difference?.step, other.difference?.changed], ["implement", ["allowedProtected"]]);
      const manifest = await run.engine.manifest(runId);
      assert.deepEqual(other.recordedByAnother, { commit: manifest.definitions.commit });
    });

    test("the approve command allows the listed files too, and its own allow lines go on working", async () => {
      const t = await played(kind, { ...LISTED, planFiles: ["src/slug.js", "LICENSE", "CLAUDE.md"], alsoWrites: [{ LICENSE: "MIT\n", "CLAUDE.md": "# c\n" }] }, ["alice"]);
      const run = t.start();
      await run.tick();
      t.say("alice", `/foundry approve ${t.plan()}\nallow: CLAUDE.md`);
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(applied(await run.events()), [["approve", null, ["LICENSE", "CLAUDE.md"]]]);
    });

    test("with typed approval the comment gives the line to copy, and a thumbs-up gets one reply and starts nothing", async () => {
      const t = await played(kind, LISTED, ["alice"], "thumbs-up", undefined, "typed");
      const run = t.start();
      await run.tick();
      const id = t.plan();
      assert.match(open(t.ours().at(-1)!), new RegExp(`/foundry approve ${id}\\nallow: LICENSE`));
      t.react("alice");
      await run.tick();
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"]);
      assert.equal(t.ours().filter((c) => /does not approve this plan/.test(c)).length, 1, "told once");
      assert.deepEqual(applied(await run.events()), []);
      t.say("alice", `/foundry approve ${id}\nallow: LICENSE`);
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
    });

    test("a protected file the plan did not list asks an approver and spends no fix round; a stranger's reaction allows nothing; yes goes on", async () => {
      const t = await played(kind, { alsoWrites: [{ LICENSE: "MIT\n" }] }, ["alice"], "thumbs-up");
      const run = t.start();
      await run.tick();
      t.react("alice");
      await run.tick();
      const ask = t.ours().at(-1)!;
      assert.match(open(ask), /protected files the plan did not list/);
      assert.match(open(ask), /LICENSE/);
      assert.deepEqual(agents(t), ["planner", "implementer"], "the fixer was not called");
      assert.deepEqual(await states(run), ["waiting"]);
      t.react("mallory");
      await run.tick();
      assert.deepEqual(await states(run), ["waiting"], "a stranger's reaction allows nothing");
      t.react("alice");
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(agents(t), ["planner", "implementer", "reviewer"]);
      const calls = t.model.calls.length;
      assert.deepEqual((await replay(run.engine, (await run.runs())[0]!.runId)).difference, null);
      assert.equal(t.model.calls.length, calls, "replay called the model");
    });

    test("no to an unlisted protected file sends it to the fixer to undo, as before", async () => {
      const t = await played(kind, { alsoWrites: [{ LICENSE: "MIT\n" }, { LICENSE: null }] }, ["alice"], "thumbs-up");
      const run = t.start();
      await run.tick();
      t.react("alice");
      await run.tick();
      t.say("alice", "/foundry reject undo the licence change");
      await run.tick();
      assert.deepEqual(await states(run), ["delivered"]);
      assert.deepEqual(agents(t), ["planner", "implementer", "fixer", "reviewer"]);
    });

    test("Foundry's approve command is not in ticket.comments, so an agent never reads its allow line as scope", async () => {
      const t = await played(kind, {}, ["alice"]);
      // A member of the project is trusted as ticket text; Foundry's own commands are left out of it all the same.
      t.say("bob", "/foundry approve abcdef1234\nallow: LICENSE", { trusted: true });
      t.say("bob", "Mind the tabs.", { trusted: true });
      const run = t.start();
      await run.tick();
      assert.deepEqual(t.model.calls[0]!.input.ticket.comments, ["Mind the tabs."]);
    });
  });
}
