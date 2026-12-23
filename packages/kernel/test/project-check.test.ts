// Intent: `foundry project check` gives each gate pass the time limit a run's gate step would. It stopped every pass at a
// fixed 10 minutes, so it could time out on a gate that a run with a 30-minute step accepts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commitAll, sandbox, write } from "./support.ts";

test("project check stops a gate pass at the shortest time limit of the workflow's gate steps", () => {
  const box = sandbox();
  const flow = "factory/workflows/fix-and-test.ts";
  const before = readFileSync(join(box.factory, flow), "utf8");
  // The baseline step keeps its 2 minutes, which the 5-second gate would fit.
  const after = before.replace('verify: gate(projectGates, { timeout: "2m" })', 'verify: gate(projectGates, { timeout: "1s" })');
  assert.notEqual(after, before);
  write(box.factory, {
    [flow]: after,
    "factory/projects/greeter.ts": `import { project } from "@foundry/kernel";\nexport default project("greeter", { repo: "../greeter", environment: "node-24", gates: [{ name: "slow", run: "sleep 5" }], workflow: "fix-and-test" });\n`,
  });
  commitAll(box.factory, "chore: a slow gate and a short step");

  const { code, out, err } = box.cli(["project", "check", "greeter"]);
  assert.equal(code, 1, out);
  assert.match(err, /round 1: slow\n.*timeout/);
});
