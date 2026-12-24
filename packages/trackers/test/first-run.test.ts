// Intent: faults of the first real run, on both played trackers - a project the one token was not given failed at
// every poll, and the label that asks for a run did not exist on a repository new to Conveyor.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { healthLine } from "@conveyor/kernel";
import { played } from "./harness.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("a repository the token was not given is asked for once, and says so; it is asked again after a minute and by a restart", async () => {
      const t = await played(kind, {});
      t.hosted.state.lost = true;
      const run = t.start();
      await run.tick();
      await run.tick();
      assert.equal(t.hosted.asked.length, 1);
      assert.equal(run.warnings.length, 1);
      assert.match(healthLine({ queued: 0, running: 0, waiting: 0 }, { pid: 1, writtenAt: 0, polls: run.health(), diskBytes: null }, Date.now()),
        /; pilot: not polled: the token was not given this repository; give it access \(or install the app on it\) and it is polled again within a minute$/);

      t.hosted.state.lost = false;
      const again = t.start();
      await again.tick();
      assert.equal((await again.runs())[0]!.state, "waiting");
      assert.deepEqual(again.warnings, []);
    });

    test("the label that asks for a run is made when the repository has none", async () => {
      const t = await played(kind, {});
      await t.start().tick();
      assert.deepEqual([...t.hosted.labels], ["conveyor:ready"]);
    });
  });
}
