// Intent: FOUN-48 piece 1, joined: a ticket goes through the real engine, real Docker, the real browser workflow and the
// real GitLab or GitHub client to a change request, with only the host and the model played and nothing posted live. A
// visible change to a tiny node server gives the before-and-after pair in the change request text (on GitHub, pictures
// linked by commit on a branch of their own, and a delivery tried again pushes nothing twice); an app that does not start
// in the new version reaches the fixer for 2 rounds; one that starts in neither is delivered saying so; a change to nothing
// visible gets one line; only a run's egress proxy stands on a network that is not internal; replay calls no model and
// posts nothing again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPng, replay } from "@conveyor/kernel";
import { GitHubForge } from "@conveyor/trackers";
import { commitAll, git, write } from "../../trackers/test/support.ts";
import { internetless, keep, nothingLeft, through, timeout } from "./joined-support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const IMAGE = "mcr.microsoft.com/playwright:v1.59.1-noble@sha256:b0ab6f3cb99aa7803adbc14d9027ec1785fc6e433b97e134e0f8fe61683b6b53";
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@playwright/test": { version: "1.59.1" } } });
const server = (title: string) => `const http = require("node:http");
http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<!doctype html><body style='font:20px sans-serif'><h1>${title}</h1><p>A support lookup by email.</p></body>");
}).listen(3000);
`;
const EXIT = (code: number) => `process.exit(${code});\n`;

const SETTINGS = (start: string, port: number, ready: string, visible: string[]) =>
  `browser: { start: ${JSON.stringify(start)}, port: ${port}, ready: ${JSON.stringify(ready)}, visible: ${JSON.stringify(visible)}, image: ${JSON.stringify(IMAGE)}, playwright: "1.59.1", startTimeout: "1m" },`;

const sample = (base: string) => {
  const dir = scratch("joined-app");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "server.js": base, "package-lock.json": LOCK, "src/slug.js": "export const slug = (t) => t;\n" });
  commitAll(dir, "chore: the app");
  return dir;
};

const pages = [{ address: "/", name: "home", signIn: false }];
const points = ["A support person finds a user by email"];

const PAIR = /<details open><summary>Desktop, 1280 px wide<\/summary>[\s\S]*!\[Before\]\([^)]+\)[\s\S]*!\[After\]\([^)]+\)[\s\S]*<details><summary>Phone, 390 px wide<\/summary>[\s\S]*!\[Before\]\([^)]+\)[\s\S]*!\[After\]\([^)]+\)/;

for (const host of ["gitlab", "github"] as const) {
  test(`a visible change on a played ${host} gives the before-and-after pair, then replays with no model`, { timeout }, async () => {
    const { t, engineRun, row, networks } = await through({
      host, environment: "node-24", settings: SETTINGS("node server.js", 3000, "/", ["server.js"]),
      repository: () => sample(server("Find a user")),
      play: { points, pages, planFiles: ["server.js"], alsoWrites: [{ "server.js": server("Find a user by email") }] },
    });
    const description: string = (host === "gitlab" ? t.hosted.merges[0]?.description : t.hosted.pulls[0]?.body) ?? "";
    keep(`joined-${host}-visible.md`, description);
    assert.equal(row.state, "delivered", row.reason ?? "");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 0, "a fix round was spent");
    assert.match(description, /\*\*Before and after\*\*/);
    assert.match(description, PAIR);
    if (host === "gitlab") {
      assert.equal(t.hosted.uploads.size, 4);
      for (const file of t.hosted.uploads.values()) assert.equal(checkPng(file.bytes).ok, true);
    } else {
      const shown = [...description.matchAll(/!\[(?:Before|After)\]\((http[^)]+)\)/g)].map((m) => m[1]!);
      assert.equal(shown.length, 4);
      for (const url of shown) {
        const [, commit, path] = /\/blob\/([0-9a-f]{40})\/(pictures\/[0-9a-f]{32}\.png)\?raw=true$/.exec(url) ?? assert.fail(`not a link by commit: ${url}`);
        assert.equal(checkPng(t.hosted.raw(`${commit}:${path}`)).ok, true, path);
      }
      const tip = t.hosted.git("rev-parse", "refs/heads/conveyor-evidence");
      assert.throws(() => t.hosted.git("merge-base", "refs/heads/main", tip), "the pictures share no history with the code");
      const commits = t.hosted.dataCommits.length;
      const forge = new GitHubForge(t.hosted.options);
      for (const path of t.hosted.git("ls-tree", "-r", "--name-only", tip).split("\n")) await forge.upload({ name: "again.png", bytes: t.hosted.raw(`${tip}:${path}`) });
      assert.equal(t.hosted.dataCommits.length, commits, "a picture was pushed twice");
      assert.equal(t.hosted.git("rev-parse", "refs/heads/conveyor-evidence"), tip);
    }
    internetless(networks);
    const calls = t.model.calls.length;
    const writes = host === "gitlab" ? t.hosted.uploads.size : t.hosted.writes.length;
    assert.deepEqual((await replay(engineRun.engine, row.runId)).difference, null);
    assert.equal(t.model.calls.length, calls, "replay called the model");
    assert.equal(host === "gitlab" ? t.hosted.uploads.size : t.hosted.writes.length, writes, "replay wrote again");
    assert.equal((host === "gitlab" ? t.hosted.merges : t.hosted.pulls).length, 1);
    await nothingLeft(row.runId);
  });
}

test("an app that stops in the new version reaches the fixer for 2 rounds, then a person", { timeout }, async () => {
  const { t, row, networks } = await through({
    environment: "node-24", settings: SETTINGS("node server.js", 3000, "/", ["server.js"]),
    repository: () => sample(server("Find a user")),
    play: { points, pages, planFiles: ["server.js"], alsoWrites: [{ "server.js": EXIT(1) }, { "server.js": EXIT(2) }, { "server.js": EXIT(3) }] },
  });
  keep("joined-new-fails-networks.json", JSON.stringify([...networks], null, 1));
  assert.equal(row.state, "needs_person", row.reason ?? "");
  assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 2);
  assert.equal(t.hosted.merges.length, 0);
  internetless(networks);
  await nothingLeft(row.runId);
});

test("an app that starts in neither version is delivered, saying it was not verified in a browser", { timeout }, async () => {
  const { t, row, networks } = await through({
    environment: "node-24", settings: SETTINGS("node server.js", 3000, "/", ["server.js"]),
    repository: () => sample(EXIT(1)),
    play: { points, pages, planFiles: ["server.js"], alsoWrites: [{ "server.js": EXIT(2) }] },
  });
  const description: string = t.hosted.merges[0]?.description ?? "";
  keep("joined-neither-merge-request.md", description);
  assert.equal(row.state, "delivered", row.reason ?? "");
  assert.match(description, /Not verified in a browser: neither the old nor the new version started\./);
  assert.equal(t.hosted.uploads.size, 0);
  internetless(networks);
  await nothingLeft(row.runId);
});

test("a change that shows in no file of a page gets one line and no pictures", { timeout }, async () => {
  const { t, row, networks } = await through({
    environment: "node-24", settings: SETTINGS("node server.js", 3000, "/", ["server.js"]),
    repository: () => sample(server("Find a user")),
    play: { points, pages, planFiles: ["src/slug.js"] },
  });
  const description: string = t.hosted.merges[0]?.description ?? "";
  keep("joined-nothing-visible-merge-request.md", description);
  assert.equal(row.state, "delivered", row.reason ?? "");
  assert.match(description, /No visible change: no file that shows on a page was changed\./);
  assert.doesNotMatch(description, /\*\*Before and after\*\*/);
  assert.equal(t.hosted.uploads.size, 0);
  internetless(networks);
  await nothingLeft(row.runId);
});
