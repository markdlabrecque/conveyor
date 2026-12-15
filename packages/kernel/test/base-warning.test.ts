// Intent: the third plan's piece 1. Seymour's project took the default branch (main) while its work merged into
// develop, and `foundry project check` said nothing. It now warns when most recently merged change requests went
// into another branch than the project's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { baseWarning } from "../src/check.ts";

test("a project on main is warned when all of the last 14 merged change requests went into develop", () => {
  assert.equal(
    baseWarning("main", Array(14).fill("develop")),
    'the last 14 merged change requests mostly went into develop (14 of 14), but this project uses main: if develop is where its work lands, set branch: "develop" in the project file',
  );
});

test("no warning when most went into the project's branch, or there is nothing merged yet", () => {
  assert.equal(baseWarning("develop", Array(14).fill("develop")), null);
  assert.equal(baseWarning("main", ["main", "main", "main", "release"]), null);
  assert.equal(baseWarning("main", ["main", "develop"]), null);
  assert.equal(baseWarning("main", []), null);
});
