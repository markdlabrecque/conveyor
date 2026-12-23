// Intent: the captain's ask to "give each rarely reached role three harness starts ... each with a hidden check seen to
// fail on a played wrong output and pass on a right one". The starts of the writing roles show their case's hidden check
// fail and pass through the examples in role-starts.test.ts; the refiner's, replanner's and browser cases' starts are
// scored by data, so the hidden check each of those cases holds for a whole run is shown here: it fails on the case's
// repository as it stands (nothing done) and passes once the files a right change leaves are laid over it.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { scratch } from "../../kernel/test/scratch.ts";
import { BENCH, SOLUTIONS } from "./case-solutions.ts";

function hidden(id: string, solved: boolean): number {
  const dir = scratch(`role-case-${id}-${solved ? "right" : "none"}`);
  cpSync(join(BENCH, id, "repo"), dir, { recursive: true });
  cpSync(join(BENCH, id, "hidden"), join(dir, ".bench-hidden"), { recursive: true });
  const solution = SOLUTIONS[id]!;
  if (solved && "from" in solution) cpSync(join(BENCH, solution.from), dir, { recursive: true });
  else if (solved) for (const [path, text] of Object.entries(solution)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
  // The check runs `node --test`, which must run its files also while Conveyor's own tests run it.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  return spawnSync(process.execPath, ["--test", ".bench-hidden/check.mjs"], { cwd: dir, env, encoding: "utf8" }).status ?? -1;
}

for (const id of Object.keys(SOLUTIONS)) {
  test(`${id}: the case's hidden check fails with nothing done and passes on a right change`, () => {
    assert.notEqual(hidden(id, false), 0, "the hidden check passed with nothing done");
    assert.equal(hidden(id, true), 0, "the hidden check failed on the right change");
  });
}
