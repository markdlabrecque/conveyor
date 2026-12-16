// Intent: FOUN-48 piece 1, on real Docker and the real pinned Playwright image: the app of an old and a new commit
// are each started in a run container with no way out, a browser container that shares only its network, with no
// capability, a read-only disk and no project file, takes the pages at 1280 and 390 px, the pair is cropped to the
// first difference, and every container is gone afterwards. A new version that does not
// start is told apart from an old one that does.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPng, environment, type BrowserSettings } from "@foundry/kernel";
import { DockerExecutor } from "@foundry/sandbox";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { browse, containers } from "./browse-support.ts";

const IMAGE = "mcr.microsoft.com/playwright:v1.59.1-noble@sha256:b0ab6f3cb99aa7803adbc14d9027ec1785fc6e433b97e134e0f8fe61683b6b53";
const SETTINGS: BrowserSettings = {
  start: "node server.js", port: 3000, ready: "/", visible: ["server.js"], image: IMAGE, playwright: "1.59.1", startTimeout: "1m",
};
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@playwright/test": { version: "1.59.1" } } });
const server = (title: string, color: string) => `
const http = require("node:http");
http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<!doctype html><body style='font:20px sans-serif'><h1 style='color:${color}'>${title}</h1><p>A support lookup by email.</p></body>");
}).listen(3000);
`;

function app() {
  const dir = mkdtempSync(join(tmpdir(), "foundry-browser-app-"));
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "server.js": server("Find a user", "black"), "package-lock.json": LOCK });
  commitAll(dir, "chore: start");
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, { "server.js": server("Find a user by email", "crimson") });
  commitAll(dir, "feat: show the lookup by email");
  const head = git(dir, "rev-parse", "HEAD");
  write(dir, { "server.js": "process.exit(1);\n" });
  commitAll(dir, "fix: break it");
  const broken = git(dir, "rev-parse", "HEAD");
  write(dir, { "server.js": "process.exit(2);\n" });
  commitAll(dir, "fix: break it differently");
  return { dir, base, head, broken, alsoBroken: git(dir, "rev-parse", "HEAD") };
}

const env = environment("node-24", { image: "node:24-slim", setup: [], egress: [], limits: { cpus: 2, memoryMb: 2048, pids: 512 } });
const run = (source: ReturnType<typeof app>, from: string, to: string) =>
  browse({ repository: source.dir, settings: SETTINGS, environment: env, pages: [{ address: "/", name: "home", signIn: false }] }, from, to);

test("the old and the new app are photographed in a confined browser, and nothing is left running", { timeout: 15 * 60_000 }, async () => {
  const source = app();
  const { output, artifacts, id } = await run(source, source.base, source.head);
  assert.equal(output.outcome, "verified", JSON.stringify(output));
  assert.deepEqual(output.pictures.map((p) => [p.page, p.view, p.state]), [["home", "desktop", "changed"], ["home", "phone", "changed"]]);
  for (const picture of output.pictures) {
    for (const ref of [picture.before!, picture.after!]) assert.equal(checkPng(await artifacts.readBytes(id, ref.artifact)).ok, true);
  }
  assert.ok(output.pictures.every((p) => p.before!.width === p.after!.width && p.after!.height <= 900));
  assert.deepEqual(containers(id), [], "a container was left behind");
});

test("a new version that does not start is reported as broken, and an old one that does not start is not", { timeout: 15 * 60_000 }, async () => {
  const source = app();
  const { output: broken, id: brokenId } = await run(source, source.head, source.broken);
  assert.equal(broken.outcome, "new-failed");
  assert.equal(broken.broken, true);
  const { output: neither, id: neitherId } = await run(source, source.broken, source.alsoBroken);
  assert.equal(neither.outcome, "not-verified");
  assert.deepEqual([...containers(brokenId), ...containers(neitherId)], []);
});

// Intent: FOUN-48 piece 3 - Seymour's pages ask a font host for fonts they do not need; that request failing must not make
// the picture say an outside service was down, while a host the project did not name still does.
test("a failed request to a host the project calls optional is no offline state, and one to any other host is", { timeout: 15 * 60_000 }, async () => {
  const page = (host: string) => `
const http = require("node:http");
http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<!doctype html><link rel='stylesheet' href='https://${host}/css'><body style='font:20px sans-serif'><h1>Find a user</h1></body>");
}).listen(3000);
`;
  const dir = mkdtempSync(join(tmpdir(), "foundry-browser-app-"));
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "server.js": page("fonts.test.invalid"), "package-lock.json": LOCK });
  commitAll(dir, "chore: start");
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, { "server.js": page("fonts.test.invalid").replace("Find a user", "Find a user by email") });
  commitAll(dir, "feat: show the lookup by email");
  const head = git(dir, "rev-parse", "HEAD");
  const pages = [{ address: "/", name: "home", signIn: false }];
  const asked = await browse({ repository: dir, settings: SETTINGS, environment: env, pages }, base, head);
  const optional = await browse({ repository: dir, settings: { ...SETTINGS, optionalHosts: ["fonts.test.invalid"] }, environment: env, pages }, base, head);
  assert.match(asked.output.pictures[0]!.caption, /An outside service was not reachable/);
  assert.equal(optional.output.outcome, "verified");
  assert.deepEqual(optional.output.pictures.map((p) => p.caption), ["", ""]);
  assert.deepEqual([...containers(asked.id), ...containers(optional.id)], []);
});
