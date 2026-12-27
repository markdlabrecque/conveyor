// Intent: CNV-84 - `convey link`, `links` and `unlink` record, list and take off the tickets a ticket waits for.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commitAll, sandbox, write } from "../../kernel/test/support.ts";

test("convey link, links and unlink against a data folder", { timeout: 60_000 }, () => {
  const box = sandbox();
  const path = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, { "factory/projects/greeter.ts": readFileSync(path, "utf8").replace("labels:", `tracker: { kind: "github", repository: "o/greeter" },\n  labels:`) });
  commitAll(box.factory, "feat: greeter's tickets come from GitHub");

  const linked = box.cli(["link", "GRT-2", "--after", "GRT-1"]);
  assert.equal(linked.code, 0, linked.err);
  assert.equal(linked.out, "GRT-2 waits for GRT-1\n");
  assert.equal(box.cli(["links"]).out, "GRT-2 waits for GRT-1\n");
  const cycle = box.cli(["link", "GRT-1", "--after", "GRT-2"]);
  assert.equal(cycle.code, 1);
  assert.match(cycle.err, /would make a cycle: GRT-1 → GRT-2 → GRT-1/);
  assert.equal(box.cli(["link", "GRT-2"]).code, 1, "--after is needed");

  const unlinked = box.cli(["unlink", "GRT-2", "--after", "GRT-1"]);
  assert.equal(unlinked.code, 0, unlinked.err);
  assert.equal(unlinked.out, "GRT-2 no longer waits for GRT-1\n");
  assert.equal(box.cli(["links"]).out, "");
  const again = box.cli(["unlink", "GRT-2", "--after", "GRT-1"]);
  assert.equal(again.code, 1);
  assert.match(again.err, /GRT-2 does not wait for GRT-1/);
});
