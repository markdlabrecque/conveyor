// Intent: FOUN-48 piece 1, joined: a ticket goes through the real engine, real Docker, the real browser workflow and the
// real GitLab client to a merge request, with only the GitLab host and the model played and nothing posted live. The
// Registry's commits 3fbc7236 and d1e8b895 (merge request 289) give the support lookup pair in the merge request text; an
// app that does not start in the new version reaches the fixer for 2 rounds; one that starts in neither is delivered saying
// so; a change to nothing visible gets one line; only a run's egress proxy stands on a network that is not internal; replay
// calls no model and posts nothing again. The Registry cannot be broken sensibly on demand, so the three other cases use a tiny
// node server as the app.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { checkPng, replay } from "@foundry/kernel";
import { DockerExecutor } from "@foundry/sandbox";
import { played } from "../../trackers/test/harness.ts";
import { commitAll, git, write } from "../../trackers/test/support.ts";
import { containers } from "./browse-support.ts";

const run = promisify(execFile);
const EVIDENCE = process.env.JOURNEY_EVIDENCE;
const keep = (name: string, data: string | Buffer) => {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, name), data);
};
const IMAGE = "mcr.microsoft.com/playwright:v1.59.1-noble@sha256:b0ab6f3cb99aa7803adbc14d9027ec1785fc6e433b97e134e0f8fe61683b6b53";
const REGISTRY = process.env.REGISTRY_REPOSITORY ?? join(homedir(), ".config/infinitary/fleet/Affinity-Client-Registry");
const BASE = "3fbc7236";
const HEAD = "d1e8b895";
const registryHere = existsSync(REGISTRY) && (() => { try { git(REGISTRY, "cat-file", "-e", `${HEAD}^{commit}`); return true; } catch { return false; } })();
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@playwright/test": { version: "1.59.1" } } });
const server = (title: string) => `const http = require("node:http");
http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<!doctype html><body style='font:20px sans-serif'><h1>${title}</h1><p>A support lookup by email.</p></body>");
}).listen(3000);
`;
const EXIT = (code: number) => `process.exit(${code});\n`;

/**
 * Each container of the runs with the networks it sat on and whether each was internal, seen while they run: a removed
 * one cannot be read afterwards. A browser container shares its app's network, so it shows none of its own.
 */
function watchNetworks() {
  const seen = new Map<string, { run: string; networks: string[]; internal: boolean[] }>();
  const internal = new Map<string, boolean>();
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const names = (await run("docker", ["ps", "--all", "--filter", "label=foundry.run", "--format", '{{.Names}} {{index .Labels "foundry.run"}}'])).stdout.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]);
      for (const [name, label] of names) {
        if (seen.has(name)) continue;
        const networks = (await run("docker", ["inspect", name, "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}"]).catch(() => ({ stdout: "" }))).stdout.split(/\s+/).filter(Boolean);
        if (!networks.length) continue;
        for (const network of networks) {
          if (internal.has(network)) continue;
          const flag = (await run("docker", ["network", "inspect", network, "--format", "{{.Internal}}"]).catch(() => ({ stdout: "" }))).stdout.trim();
          if (flag) internal.set(network, flag === "true");
        }
        seen.set(name, { run: label, networks, internal: networks.map((n) => internal.get(n) ?? false) });
      }
    } finally { busy = false; }
  }, 200);
  return { seen, stop: () => clearInterval(timer) };
}
type Networks = ReturnType<typeof watchNetworks>["seen"];

/** What this run left in Docker, with when it was made and what owns it; the installed service may have runs of its own beside it. */
const nothingLeft = async (runId: string) => {
  const left = containers(runId);
  if (!left.length) return;
  const detail = (await run("docker", ["ps", "--all", "--filter", "label=foundry.run", "--format", "{{.Names}} {{.Status}} created {{.CreatedAt}} {{.Labels}}"])).stdout;
  assert.fail(`left behind by ${runId}:\n${detail}`);
};

const waitMs = 40 * 60_000;
const timeout = 50 * 60_000;
const SETTINGS = (start: string, port: number, ready: string, visible: string[]) =>
  `browser: { start: ${JSON.stringify(start)}, port: ${port}, ready: ${JSON.stringify(ready)}, visible: ${JSON.stringify(visible)}, image: ${JSON.stringify(IMAGE)}, playwright: "1.59.1", startTimeout: "1m" },`;

/** The pilot project of the played tracker, pointed at a repository, an environment and the browser workflow, with a gate that cannot fail. */
const adapt = (repository: () => string, environment: string) => (made: { factory: string; repo: string }) => {
  made.repo = repository();
  const file = join(made.factory, "factory/projects/pilot.ts");
  const text = readFileSync(file, "utf8")
    .replace('environment: "node-24",', `environment: ${JSON.stringify(environment)},`)
    .replace(/gates: \[[\s\S]*?\n {2}\],/, 'gates: [{ name: "check", run: "node -e 0" }],')
    .replace('workflow: "ticket-to-merge-request",', 'workflow: "ticket-to-merge-request-browser",');
  writeFileSync(file, text);
  commitAll(made.factory, "chore: browser workflow");
};

async function through(options: { repository: () => string; environment: string; settings: string; play: Parameters<typeof played>[1] }) {
  const watcher = watchNetworks();
  try {
    return await drive(options, watcher.seen);
  } finally {
    watcher.stop();
  }
}

async function drive(options: Parameters<typeof through>[0], seen: Networks) {
  const executor = new DockerExecutor({ cacheDir: mkdtempSync(join(tmpdir(), "foundry-joined-cache-")) });
  const t = await played("gitlab", options.play, ["alice"], undefined, options.settings, undefined, { executor, repo: adapt(options.repository, options.environment), waitMs });
  const engineRun = t.start();
  await engineRun.tick();
  t.say("alice", `/foundry approve ${t.plan()}`);
  await engineRun.tick();
  const [row] = await engineRun.runs();
  return { t, engineRun, row: row!, networks: new Map([...seen].filter(([, c]) => c.run === row!.runId || c.run.startsWith(`${row!.runId}-`))) };
}

/** Only a run's egress proxy may stand on a network that is not internal; every other container is on internal ones alone. */
const internetless = (seen: Networks) => {
  const others = [...seen].filter(([name]) => !name.endsWith("-proxy"));
  assert.ok(others.length > 0, "no container of the runs was seen");
  assert.deepEqual(others.filter(([, c]) => c.internal.includes(false)).map(([name]) => name), [], "a container is on a network that is not internal");
};

const sample = (base: string) => {
  const dir = mkdtempSync(join(tmpdir(), "foundry-joined-app-"));
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "server.js": base, "package-lock.json": LOCK, "src/slug.js": "export const slug = (t) => t;\n" });
  commitAll(dir, "chore: the app");
  return dir;
};

const pages = [{ address: "/", name: "home", signIn: false }];
const points = ["A support person finds a user by email"];

test("the Registry's support lookup change becomes a merge request with the pair, then replays with no model", { skip: !registryHere && "the Registry's clone is not here", timeout }, async () => {
  const paths = git(REGISTRY, "diff", "--name-status", BASE, HEAD).split("\n").map((l) => l.split("\t") as [string, string]);
  const shown = paths.filter(([, p]) => !/^(CLAUDE\.md|docs\/|tests\/)/.test(p) && !/\.test\.ts$/.test(p));
  const files = Object.fromEntries(shown.map(([status, path]) => [path, status === "D" ? null : execFileSync("git", ["show", `${HEAD}:${path}`], { cwd: REGISTRY, encoding: "utf8", maxBuffer: 64 << 20 })]));
  const registry = (await import("../../../factory/projects/registry.ts")).default as unknown as { browser: { [k: string]: unknown } };
  const { t, engineRun, row, networks } = await through({
    environment: "registry", settings: `browser: ${JSON.stringify(registry.browser)},`,
    repository: () => {
      const dir = mkdtempSync(join(tmpdir(), "foundry-joined-registry-"));
      git(tmpdir(), "clone", "--quiet", "--no-hardlinks", REGISTRY, dir);
      git(dir, "checkout", "--quiet", "-B", "main", BASE);
      return dir;
    },
    play: { points, pages: [{ address: "/support?q=soylent", name: "support", signIn: true }], planFiles: Object.keys(files), alsoWrites: [files] },
  });
  const description: string = t.hosted.merges[0]?.description ?? "";
  keep("joined-registry-merge-request.md", description);
  [...t.hosted.uploads.values()].forEach((file: { bytes: Buffer }, i: number) => keep(`joined-registry-upload-${i}.png`, file.bytes));
  keep("joined-registry-networks.json", JSON.stringify([...networks], null, 1));
  assert.equal(row.state, "delivered", row.reason ?? "");
  assert.match(description, /\*\*Before and after\*\*/);
  assert.match(description, /<details open><summary>Desktop, 1280 px wide<\/summary>[\s\S]*!\[Before\]\(.*\/uploads\/[0-9a-f]{32}\/[^)]*support-desktop-before\.png\)[\s\S]*!\[After\]\(.*support-desktop-after\.png\)/);
  assert.match(description, /<details><summary>Phone, 390 px wide<\/summary>[\s\S]*support-phone-before\.png[\s\S]*support-phone-after\.png/);
  assert.equal(t.hosted.uploads.size, 4);
  for (const file of t.hosted.uploads.values()) assert.equal(checkPng(file.bytes).ok, true);
  internetless(networks);
  const calls = t.model.calls.length;
  const uploads = t.hosted.uploads.size;
  assert.deepEqual((await replay(engineRun.engine, row.runId)).difference, null);
  assert.equal(t.model.calls.length, calls, "replay called the model");
  assert.equal(t.hosted.merges.length, 1);
  assert.equal(t.hosted.uploads.size, uploads, "replay uploaded again");
  await nothingLeft(row.runId);
});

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
