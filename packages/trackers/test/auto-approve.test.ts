// Intent: CNV-66 - on the standard workflow a plan that asks nothing and lists no protected file goes on without waiting.
// Intake posts it on the ticket once, as "Conveyor is going ahead with this plan." with how to stop it, records
// `ticket.told`, and never labels the ticket as waiting for approval. A second poll or a restart posts nothing more, and a
// run that ended before any poll saw it tells the plan before its end. The factory, engine, git and gates are real; the
// tracker and the model are played.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { GitHubTickets, GitLabTickets } from "@conveyor/trackers";
import { played } from "./harness.ts";
import { commitAll, PILOT_WORKFLOW, write } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const HEADING = "Conveyor is going ahead with this plan.";
const open = (comment: string) => comment.split("<details>")[0]!;
/** The pilot project on the standard workflow instead of careful-development. */
const standard = (made: { factory: string }) => {
  const file = join(made.factory, "factory/projects/pilot.ts");
  write(made.factory, { "factory/projects/pilot.ts": readFileSync(file, "utf8").replace(PILOT_WORKFLOW, 'workflow: "ticket-to-merge-request",') });
  commitAll(made.factory, "chore: the pilot on the standard workflow");
};
const told = (events: { type: string }[]) => events.filter((e) => e.type === "ticket.told").length;

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("a run that ended before a poll saw it posts the plan once, before its end, and never waits for approval", async (context) => {
      const t = await played(kind, {}, ["alice"], undefined, undefined, undefined, { repo: standard });
      const added: string[] = [];
      const source = (kind === "github" ? GitHubTickets : GitLabTickets).prototype;
      const set = source.setLabels;
      context.mock.method(source, "setLabels", async function (this: typeof source, id: string, change: { add: string[]; remove: string[] }) {
        added.push(...change.add);
        return set.call(this, id, change);
      });
      const run = t.start();
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.deepEqual(t.model.calls.map((c) => c.agent), ["planner", "implementer", "reviewer"]);
      const answered = (await run.events()).find((e) => e.type === "gate.answered")!;
      assert.deepEqual([answered.step, answered.payload.choice, answered.payload.via], ["approve", "approve", "auto"]);
      const ours = t.ours();
      assert.equal(ours.length, 2, "the plan, and the end");
      assert.ok(open(ours[0]!).startsWith(HEADING), ours[0]);
      assert.match(open(ours[0]!), /Trim the title/);
      assert.match(open(ours[0]!), /- Stop it: `\/convey cancel`/);
      assert.doesNotMatch(open(ours[1]!), /going ahead/);
      assert.equal(told(await run.events()), 1);
      assert.equal(added.some((l) => /conveyor:approval/.test(l)), false, `labels added: ${added.join(", ")}`);

      await run.tick();
      const again = t.start();
      await again.tick();
      assert.equal(t.ours().length, 2, "a second poll and a restart post nothing more");
      assert.equal(told(await again.events()), 1);
    });

    test("a live run's poll posts the plan once and marks it running; a restart posts nothing more", async () => {
      let release = () => {};
      const building = new Promise<void>((resolve) => void (release = resolve));
      const t = await played(kind, { before: (agent) => (agent === "implementer" ? building : undefined) }, ["alice"], undefined, undefined, undefined, { repo: standard });
      const run = t.start();
      await run.poll();
      const { runId } = (await run.runs())[0]!;
      while (!(await run.engine.store.gates(runId)).some((g) => g.answeredAt !== null)) await new Promise((resolve) => setTimeout(resolve, 20));
      await run.poll();
      assert.equal(t.ours().length, 1);
      assert.ok(open(t.ours()[0]!).startsWith(HEADING));
      assert.ok(t.labels().includes("conveyor:running"), t.labels().join(", "));
      assert.equal(t.labels().includes("conveyor:approval"), false);
      await t.start().poll();
      assert.equal(t.ours().length, 1, "a restart posts nothing more");
      release();
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.equal(t.ours().length, 2, "the plan, and the end");
      assert.equal(told(await run.events()), 1);
    });
  });
}
