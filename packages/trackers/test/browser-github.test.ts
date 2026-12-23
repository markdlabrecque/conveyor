// Intent: FOUN-48 piece 3 - on a played GitHub and a played model, the pictures of the browser step are checked PNG
// files on a branch that shares no history with the code, is never merged, and starts no CI; they are linked by
// commit in a "Before and after" section like the Registry's; a delivery tried again pushes nothing twice; and replay
// calls no model. GitHub's own image upload is not used: it is documented only for a person's OAuth or classic token.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { checkPng, crop, decode, encode, replay } from "@conveyor/kernel";
import { GitHubForge } from "@conveyor/trackers";
import { Browsers, PAGES, SETTINGS, prepared } from "./browser-stand-in.ts";
import seymour from "../../../factory/projects/seymour.ts";
import { commitAll, FIXED, REVISED, write } from "./support.ts";
import { played } from "./harness.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const BRANCH = "conveyor-evidence";

async function delivered(browsers = new Browsers()) {
  const t = await played("github", { points: ["A support person finds a user by email"], pages: PAGES }, ["alice"], undefined, SETTINGS, undefined, { executor: browsers, repo: prepared });
  const run = t.start();
  await run.tick();
  t.say("alice", `/convey approve ${t.plan()}`);
  await run.tick();
  const [row] = await run.runs();
  assert.equal(row!.state, "delivered", [row!.reason, ...run.warnings].filter(Boolean).join("\n"));
  return { t, run, row: row! };
}

/** What a person reading the pull request is given: the address of each picture. */
const links = (text: string) => [...text.matchAll(/!\[(Before|After)\]\((http[^)]+)\)/g)].map((m) => ({ side: m[1]!, url: m[2]! }));

describe("the browser step on a played GitHub", () => {
  test("the pictures are PNG files on a branch of their own, linked by commit in the pull request", async () => {
    const { t } = await delivered();
    const body: string = t.hosted.pulls[0].body;
    assert.match(body, /\*\*Before and after\*\*/);
    assert.ok(body.indexOf("**Before and after**") < body.indexOf("<details><summary>For agents</summary>"));
    const shown = links(body);
    assert.equal(shown.length, 4, "a before and an after picture, at 1280 and 390 px");

    const tip = t.hosted.git("rev-parse", `refs/heads/${BRANCH}`);
    for (const { url } of shown) {
      const [, commit, path] = new RegExp(`^${t.hosted.options.web}/octo/pilot/blob/([0-9a-f]{40})/(pictures/[0-9a-f]{32}\\.png)\\?raw=true$`).exec(url) ?? assert.fail(`not a link by commit: ${url}`);
      // Whatever the link names holds the file, and the file is a PNG.
      assert.equal(checkPng(t.hosted.raw(`${commit}:${path}`)).ok, true, path);
    }
    // Only pictures are on it.
    assert.deepEqual(t.hosted.git("ls-tree", "-r", "--name-only", tip).split("\n").every((n: string) => /^pictures\/[0-9a-f]{32}\.png$/.test(n)), true);
    // No history with the code, so that it can never be merged into it, and no CI: every commit says so.
    assert.throws(() => t.hosted.git("merge-base", "refs/heads/main", tip));
    assert.equal(t.hosted.git("rev-list", "--max-parents=0", "--count", tip), "1");
    assert.ok(t.hosted.dataCommits.length >= 4 && t.hosted.dataCommits.every((c: { message: string }) => c.message.includes("[skip ci]")));
    assert.equal(t.hosted.dataCommits[0].parents.length, 0);
    // The code's branches hold no picture, and the pull request is the only thing opened.
    assert.deepEqual(t.hosted.git("for-each-ref", "--format=%(refname)", "refs/heads").split("\n").sort(), ["refs/heads/conveyor-evidence", `refs/heads/${t.branch}`, "refs/heads/main"]);
    assert.equal(t.hosted.git("ls-tree", "-r", "--name-only", t.branch).includes(".png"), false);
    assert.equal(t.hosted.pulls.length, 1);
  });

  test("a delivery tried again finds its pictures there and pushes nothing twice", async () => {
    const { t } = await delivered();
    const tip = t.hosted.git("rev-parse", `refs/heads/${BRANCH}`);
    const commits = t.hosted.dataCommits.length;
    const writes = t.hosted.writes.length;
    const forge = new GitHubForge(t.hosted.options);
    const pictures = [...new Set(t.hosted.git("ls-tree", "-r", "--name-only", tip).split("\n"))];
    for (const path of pictures) {
      const bytes = t.hosted.raw(`${tip}:${path}`);
      const { url } = await forge.upload({ name: "again.png", bytes });
      assert.match(url, /\/blob\/[0-9a-f]{40}\/pictures\/[0-9a-f]{32}\.png\?raw=true$/);
    }
    assert.equal(t.hosted.dataCommits.length, commits, "a picture was written again");
    assert.equal(t.hosted.writes.length, writes, "something was written again");
    assert.equal(t.hosted.git("rev-parse", `refs/heads/${BRANCH}`), tip);
  });

  test("a branch that another writer moved meanwhile is built on, never overwritten", async () => {
    const { t } = await delivered();
    const forge = new GitHubForge(t.hosted.options);
    const before = t.hosted.git("rev-parse", `refs/heads/${BRANCH}`);
    // A picture the branch does not hold yet: the first one, cut shorter.
    const held = decode(t.hosted.raw(`${before}:${t.hosted.git("ls-tree", "-r", "--name-only", before).split("\n")[0]}`))!;
    t.hosted.state.raceOnce = true;
    const { url } = await forge.upload({ name: "new.png", bytes: encode(crop(held, 0, held.height - 1)) });
    const [, commit, path] = /blob\/([0-9a-f]{40})\/(pictures\/.+)\?raw=true$/.exec(url)!;
    const tip = t.hosted.git("rev-parse", `refs/heads/${BRANCH}`);
    assert.equal(commit, tip);
    assert.equal(checkPng(t.hosted.raw(`${commit}:${path}`)).ok, true);
    assert.equal(t.hosted.git("rev-list", "--count", `${before}..${tip}`), "2", "the other writer's commit and the picture's, on top of what was there");
    assert.doesNotThrow(() => t.hosted.git("merge-base", "--is-ancestor", before, tip));
  });

  test("a file that is not a PNG is never written to the branch", async () => {
    const { t } = await delivered();
    const tip = t.hosted.git("rev-parse", `refs/heads/${BRANCH}`);
    const writes = t.hosted.writes.length;
    await assert.rejects(new GitHubForge(t.hosted.options).upload({ name: "secret.png", bytes: Buffer.from("TOKEN=abc123\n".repeat(20)) }), /not a PNG/);
    assert.equal(t.hosted.git("rev-parse", `refs/heads/${BRANCH}`), tip);
    assert.equal(t.hosted.writes.length, writes);
  });

  test("replay calls no model and writes nothing again", async () => {
    const { t, run, row } = await delivered();
    const calls = t.model.calls.length;
    const writes = t.hosted.writes.length;
    assert.deepEqual((await replay(run.engine, row.runId)).difference, null);
    assert.equal(t.model.calls.length, calls, "replay called the model");
    assert.equal(t.hosted.writes.length, writes, "replay wrote");
  });

  test("a revision posts its pictures in its comment, and pictures it has in common with the first are not written again", async () => {
    const { t, run } = await delivered();
    const commits = t.hosted.dataCommits.length;
    t.say("alice", "/convey revise Treat underscores as separators too.");
    await run.tick();
    const revision = (await run.runs()).find((r) => r.workflow.startsWith("revise"))!;
    assert.equal(revision.state, "delivered", revision.reason ?? "");
    const comment = t.ours().at(-1)!;
    assert.match(comment, /Before and after/);
    assert.equal(links(comment).length, 4);
    assert.equal(t.hosted.dataCommits.length, commits);
  });
});

// Intent: FOUN-48 piece 3 with piece 2 present - Seymour's ticket checks run on a played GitHub with Conveyor's own Playwright
// (Seymour's lockfile holds none that matches), are used once and kept in the run's artifacts, and one still failing after 2
// rounds opens the pull request with "Not met" above the picture. Seymour has no browser tests, so no tests line is made.
// The settings are Seymour's own, from factory/projects/seymour.ts.
const browser = seymour.browser!;
const SEYMOUR = `browser: ${JSON.stringify({ ...browser, start: "node app.js", prepare: [], visible: ["src/**"], ready: "/" })},`;
const GOOD = (name: string) => ({
  name, point: 1, already: false, source: `import { test, expect } from "@playwright/test";\ntest("${name}", async ({ page }) => {\n  await page.goto("/admin/articles/1/edit");\n  await expect(page.getByText("Updated")).toBeVisible();\n});\n`,
});
/** The repository's lockfile holds another Playwright than Conveyor's: Seymour has none of its own. */
const otherLock = (made: { repo: string; factory: string }) => {
  prepared(made);
  write(made.repo, { "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@playwright/test": { version: "1.58.2" } } }) });
  commitAll(made.repo, "chore: another Playwright");
};
async function checked(browsers: Browsers, play: Parameters<typeof played>[1] = {}) {
  const t = await played("github", { points: ["An editor sees an Updated date"], pages: PAGES, checks: [GOOD("shows-updated")], ...play }, ["alice"], undefined, SEYMOUR, undefined, { executor: browsers, repo: otherLock });
  const run = t.start();
  await run.tick();
  t.say("alice", `/convey approve ${t.plan()}`);
  await run.tick();
  return { t, run };
}

describe("Seymour's ticket checks on a played GitHub", () => {
  test("Seymour's settings use the checks once and open an unmet one, and name no browser tests", () => {
    assert.deepEqual([browser.ticketChecks, browser.unmet, browser.tests, browser.conveyorPlaywright], ["evidence", "open", undefined, true]);
  });

  test("a check that fails before and passes after is proof in the pull request line, with the pictures beside it and no tests line", async () => {
    const browsers = new Browsers();
    browsers.checks = (side) => [{ name: "shows-updated", status: side === "old" ? "failed" : "passed", message: "" }];
    const { t, run } = await checked(browsers);
    assert.equal((await run.runs())[0]!.state, "delivered");
    const body: string = t.hosted.pulls[0].body;
    assert.match(body, /- Ticket points: 1 of 1 met \(1 by this change\)\./);
    assert.doesNotMatch(body, /Browser tests|Project tests/i);
    assert.equal(links(body).length, 4);
    const [row] = await run.runs();
    const kept = (await run.events()).find((e) => e.type === "step.finished" && e.step === "checks")!.payload as { output: { artifact: string } };
    assert.ok((await run.engine.artifacts.read(row!.runId, kept.output.artifact)).includes(GOOD("shows-updated").source), "the check is kept in the run's artifacts");
    const files: string[] = t.hosted.git("ls-tree", "-r", "--name-only", t.branch).split("\n");
    assert.deepEqual(files.filter((f) => t.hosted.git("show", `${t.branch}:${f}`).includes('test("shows-updated"')), [], "no file on the branch holds the check");
    assert.deepEqual(browsers.requests.filter((r) => r.checks).map((r) => r.checks!.only ?? "all"), ["all", "all"], "once on each version");
  });

  test("a check still failing after 2 rounds opens the pull request with Not met above the picture", async () => {
    const browsers = new Browsers();
    browsers.checks = () => [{ name: "shows-updated", status: "failed", message: "Updated is not visible" }];
    const { t, run } = await checked(browsers, { writes: [FIXED, REVISED, FIXED] });
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 2);
    const body: string = t.hosted.pulls[0].body;
    assert.match(body, /\*\*Not met\*\*\n\n- An editor sees an Updated date: The page does not show it\./);
    assert.ok(body.indexOf("**Not met**") < body.indexOf("**Before and after**"));
    assert.equal(links(body).length, 4);
  });

  test("replay calls no model and writes nothing again", async () => {
    const browsers = new Browsers();
    browsers.checks = (side) => [{ name: "shows-updated", status: side === "old" ? "failed" : "passed", message: "" }];
    const { t, run } = await checked(browsers);
    const [row] = await run.runs();
    const calls = t.model.calls.length;
    const writes = t.hosted.writes.length;
    assert.deepEqual((await replay(run.engine, row!.runId)).difference, null);
    assert.equal(t.model.calls.length, calls);
    assert.equal(t.hosted.writes.length, writes);
  });
});
