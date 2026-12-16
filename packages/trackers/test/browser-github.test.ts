// Intent: FOUN-48 piece 3 - on a played GitHub and a played model, the pictures of the browser step are checked PNG
// files on a branch that shares no history with the code, is never merged, and starts no CI; they are linked by
// commit in a "Before and after" section like the Registry's; a delivery tried again pushes nothing twice; and replay
// calls no model. GitHub's own image upload is not used: it is documented only for a person's OAuth or classic token.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { checkPng, crop, decode, encode, replay } from "@foundry/kernel";
import { GitHubForge } from "@foundry/trackers";
import { Browsers, PAGES, SETTINGS, prepared } from "./browser-stand-in.ts";
import { played } from "./harness.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const BRANCH = "foundry-evidence";

async function delivered(browsers = new Browsers()) {
  const t = await played("github", { points: ["A support person finds a user by email"], pages: PAGES }, ["alice"], undefined, SETTINGS, undefined, { executor: browsers, repo: prepared });
  const run = t.start();
  await run.tick();
  t.say("alice", `/foundry approve ${t.plan()}`);
  await run.tick();
  const [row] = await run.runs();
  assert.equal(row!.state, "delivered", row!.reason ?? "");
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
    assert.deepEqual(t.hosted.git("for-each-ref", "--format=%(refname)", "refs/heads").split("\n").sort(), ["refs/heads/foundry-evidence", `refs/heads/${t.branch}`, "refs/heads/main"]);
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
    t.say("alice", "/foundry revise Treat underscores as separators too.");
    await run.tick();
    const revision = (await run.runs()).find((r) => r.workflow.startsWith("revise"))!;
    assert.equal(revision.state, "delivered", revision.reason ?? "");
    const comment = t.ours().at(-1)!;
    assert.match(comment, /Before and after/);
    assert.equal(links(comment).length, 4);
    assert.equal(t.hosted.dataCommits.length, commits);
  });
});
