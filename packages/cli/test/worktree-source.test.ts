// Intent: FOUN-39 piece 5 - a service installed from a task's worktree records the main checkout, so removing the
// worktree does not strand upgrade, and status compares with the main checkout's main branch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sourceOf, versionLines } from "../src/service.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();

test("a linked worktree names its main checkout, which outlives it; status compares with main", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "foundry-wt-")));
  try {
    const main = join(base, "main");
    mkdirSync(main);
    git(main, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(main, "a.txt"), "1");
    git(main, "add", ".");
    git(main, "commit", "--quiet", "-m", "one");
    const built = git(main, "rev-parse", "HEAD");
    const tree = join(base, "task");
    git(main, "worktree", "add", "--quiet", "-b", "inf/task", tree);
    writeFileSync(join(tree, "b.txt"), "2");
    git(tree, "add", ".");
    git(tree, "commit", "--quiet", "-m", "two");

    assert.deepEqual(await sourceOf(tree), { checkout: main, worktree: tree });
    assert.deepEqual(await sourceOf(main), { checkout: main, worktree: null });

    // Recorded from the worktree: the main checkout. Removing the worktree leaves the source in place.
    const data = join(base, "data");
    mkdirSync(data);
    writeFileSync(join(data, "service.json"), JSON.stringify({ source: (await sourceOf(tree)).checkout, factory: null, current: built, previous: null }));
    git(main, "worktree", "remove", "--force", tree);
    assert.match((await versionLines(data)).join("\n"), /source: no newer commit/);

    // A newer commit on main is seen; one on another branch of the checkout is not what status compares with.
    writeFileSync(join(main, "c.txt"), "3");
    git(main, "add", ".");
    git(main, "commit", "--quiet", "-m", "three");
    assert.match((await versionLines(data)).join("\n"), /source: 1 newer commit\(s\)/);
    git(main, "checkout", "--quiet", "-b", "other");
    git(main, "reset", "--quiet", "--hard", built);
    assert.match((await versionLines(data)).join("\n"), /source: 1 newer commit\(s\)/, "compared with main, not the checked-out branch");

    // A recorded source that is gone is said, with how to set another.
    rmSync(main, { recursive: true, force: true });
    assert.match((await versionLines(data)).join("\n"), /is gone; foundry service upgrade --source <checkout>/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
