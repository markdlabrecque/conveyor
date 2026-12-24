// Intent: FOUN-48 piece 2, on real Docker and the pinned Playwright image: after the pictures, the project's test command
// runs in the app's container with the browser reachable and the app's address given, and the ticket's checks run in the
// browser container, which has no project file; a check that fails on the old version and passes on the new one is proof;
// text that newly overlaps is measured; no container is left behind. The project's tests are a stand-in command that
// only proves the wiring (a real suite needs Playwright in the app's image, which the project's own setup brings).
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Artifacts, environment, parseTicket, runBrowser, runChecks, type BrowserSettings } from "@conveyor/kernel";
import { DockerExecutor } from "@conveyor/sandbox";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { lostBrowser } from "../src/browser.ts";
import { containers } from "./browse-support.ts";
import { docker } from "./support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const IMAGE = "mcr.microsoft.com/playwright:v1.59.1-noble@sha256:b0ab6f3cb99aa7803adbc14d9027ec1785fc6e433b97e134e0f8fe61683b6b53";
const REPORT = "junit.xml";
// A test command that proves the wiring: the browser server answers at the endpoint it is given, and the app at its address.
const TESTS = `node -e '
const net=require("net");const u=new URL(process.env.PW_TEST_CONNECT_WS_ENDPOINT);
const s=net.connect(Number(u.port),u.hostname,async()=>{s.destroy();const r=await fetch(process.env.E2E_BASE_URL+"/");const ok=r.ok;
require("fs").writeFileSync("${REPORT}","<testsuites><testsuite name=\\"wiring\\" tests=\\"1\\"><testcase classname=\\"wiring\\" name=\\"browser server and app answer\\">"+(ok?"":"<failure message=\\"app\\"/>")+"</testcase></testsuite></testsuites>");process.exit(ok?0:1)});
s.on("error",()=>process.exit(2))'`;
const SETTINGS: BrowserSettings = {
  start: "node server.js", port: 3000, ready: "/", visible: ["server.js"], image: IMAGE, playwright: "1.59.1", startTimeout: "1m",
  tests: { run: TESTS, report: { format: "junit", path: REPORT } },
};
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@playwright/test": { version: "1.59.1" } } });
const page = (body: string) => `
const http = require("node:http");
http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<!doctype html><body style='font:20px sans-serif'>${body}</body>");
}).listen(3000);
`;
const CHECK = `import { test, expect } from "@playwright/test";
test("the page shows the tier", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Tier: gold")).toBeVisible();
});
`;

test("tests, checks and measurements run on both versions, and nothing is left running", { timeout: 20 * 60_000 }, async () => {
  const dir = scratch("checks-app");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "server.js": page("<h1>Retainers</h1>"), "package-lock.json": LOCK });
  commitAll(dir, "chore: start");
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, { "server.js": page("<h1>Retainers</h1><p>Tier: gold</p><p style='position:relative;top:-30px'>Maintained plan</p>") });
  commitAll(dir, "feat: show the tier");
  const head = git(dir, "rev-parse", "HEAD");

  const data = scratch("checks-data");
  const executor = new DockerExecutor({ cacheDir: scratch("cache") });
  const env = environment("node-24", { image: "node:24-slim", setup: [], egress: [], limits: { cpus: 2, memoryMb: 2048, pids: 512 } });
  const described = await executor.describe?.(env);
  const prepare = async (runId: string, commit: string) => {
    const folder = join(data, runId);
    mkdirSync(folder, { recursive: true });
    const workspace = await executor.prepare({ runId, project: "checks-journey", dir: folder, repo: dir, baseCommit: commit, environment: env, image: described?.image ?? null });
    await workspace.setup?.();
    return workspace;
  };
  const id = `checks-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const workspace = await prepare(id, head);
  const artifacts = new Artifacts(data);
  const ticket = parseTicket({ id: "T-1", title: "Tier", body: "Show the tier.", labels: [], source: { kind: "local" } } as any);
  const common = { runId: id, settings: SETTINGS, ticket, baseCommit: base, head, workspace, artifacts, signal: AbortSignal.timeout(15 * 60_000), makeBase: (commit: string) => prepare(`${id}-before`, commit) };
  try {
    const browsed = await runBrowser({ ...common, repository: dir, plan: { pages: [{ address: "/", name: "home", signIn: false }], points: [] }, implement: null });
    assert.equal(browsed.output.outcome, "verified", JSON.stringify(browsed.output));
    assert.deepEqual([browsed.output.tests?.ran, browsed.output.tests?.counts.passed, browsed.output.tests?.failing], [true, 1, []], JSON.stringify(browsed.output.tests));
    assert.ok(browsed.output.measured?.some((m) => m.kind === "overlap" && m.view === "desktop" && /Maintained plan/.test(m.detail)), JSON.stringify(browsed.output.measured));

    const checked = await runChecks({ ...common, checks: [{ name: "shows-tier", source: CHECK }], faults: [], round: 1 });
    assert.equal(checked.output.outcome, "ran", JSON.stringify(checked.output));
    assert.deepEqual(checked.output.results.map((r) => [r.name, r.standing]), [["shows-tier", "proof"]], "fails on the old version, passes on the new");
    assert.equal(checked.output.broken, false);
  } finally {
    await workspace.dispose();
  }
  assert.deepEqual(containers(id), [], "a container was left behind");
});

// Intent: FOUN-58 - that the browser was lost is read from its container, as the kernel and Docker keep it: a process
// refused at the limit, one ended for want of memory, or the server itself gone. A container that did none of it is fine.
test("a browser container that was refused processes, ran out of memory or stopped is known as lost, and a sound one is not", { timeout: 5 * 60_000 }, async () => {
  const names: string[] = [];
  const container = (...limits: string[]) => {
    const name = `conveyor-lost-${process.pid}-${names.length}`;
    names.push(name);
    docker("run", "--detach", "--init", "--name", name, ...limits, "node:24-slim", "sleep", "300");
    return name;
  };
  const inside = (name: string, script: string) => { try { docker("exec", name, "sh", "-c", script); } catch { /* the limit ended it */ } };
  try {
    const sound = container("--pids-limit", "64", "--memory", "256m");
    inside(sound, "echo fine");
    assert.equal(await lostBrowser(sound), null);
    const crowded = container("--pids-limit", "16");
    inside(crowded, "for i in $(seq 30); do sleep 1 & done; wait");
    await new Promise((done) => setTimeout(done, 1500)); // what it had started has ended, as the browsers have when the tests are over
    assert.match((await lostBrowser(crowded))!, /^the browser server reached its limit of processes, and [1-9]\d* were refused$/);
    // With 64 MiB the kernel sometimes ends the container's own process too, systemd then stops the whole container,
    // and it can no longer be asked what happened.
    const full = container("--memory", "256m", "--memory-swap", "256m");
    inside(full, "node -e 'const a=[];for(;;)a.push(Buffer.alloc(8<<20,1))'");
    assert.match((await lostBrowser(full))!, /^the browser server ran out of memory, and [1-9]\d* of its processes were ended$/);
    docker("kill", sound);
    assert.equal(await lostBrowser(sound), "the browser server stopped with exit code 137");
  } finally {
    for (const name of names) docker("rm", "--force", name);
  }
});

// Intent: FOUN-70's approved plan - a check that does not compile never affects another; a failed sign-in is not a failure
// of the page; and the second look and the checker are given each page's text with its links, from a failed check only
// what the page said and none of what Playwright's own account asks of its reader. FOUN-75 - a check written in TypeScript
// runs as it was written, beside plain JavaScript ones.
test("each check runs on its own, a refused sign-in runs none, and the page's text comes with a failure", { timeout: 20 * 60_000 }, async () => {
  const dir = scratch("checks-app");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "server.js": page("<h1>Retainers</h1><a href=/edit>Edit project</a>"), "package-lock.json": LOCK });
  commitAll(dir, "chore: start");
  const head = git(dir, "rev-parse", "HEAD");
  const data = scratch("checks-data");
  const executor = new DockerExecutor({ cacheDir: scratch("cache") });
  const env = environment("node-24", { image: "node:24-slim", setup: [], egress: [], limits: { cpus: 2, memoryMb: 2048, pids: 512 } });
  const described = await executor.describe?.(env);
  const id = `checks-own-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const workspace = await executor.prepare({ runId: id, project: "checks-journey", dir: data, repo: dir, baseCommit: head, environment: env, image: described?.image ?? null });
  const spec = (body: string) => `import { test, expect } from "@playwright/test";\ntest("x", async ({ page }) => {\n  await page.goto("/");\n  ${body}\n});\n`;
  // "tier" is a part of the name "other-tier": each name runs its own file alone.
  const files = [
    { name: "tier", source: spec('await expect(page.getByRole("heading", { name: "Retainers" })).toBeVisible();') },
    { name: "broken", source: spec("await expect(page.getByText(;") },
    { name: "other-tier", source: spec('await expect(page.getByRole("link", { name: "Edit workspace" })).toBeVisible({ timeout: 1000 });') },
    { name: "typed", source: `import { test, expect, type Page } from "@playwright/test";\nconst title = (page: Page): Promise<string | null> => page.locator("h1").textContent();\ntest("x", async ({ page }) => {\n  await page.goto("/");\n  expect((await title(page)) as string).toBe("Retainers");\n});\n` },
  ];
  const signal = AbortSignal.timeout(15 * 60_000);
  try {
    await workspace.setup?.();
    const request = { settings: { ...SETTINGS, tests: undefined }, pages: [{ name: "home", address: "/", signIn: false }], signIn: null, signal };
    const seen = await workspace.browse!(request, signal);
    assert.match(seen.shots.find((s) => s.view === "desktop")!.text!, /link "Edit project"[\s\S]*\/url: \/edit/);

    const ran = (await workspace.browse!({ ...request, pages: [], pictures: false, checks: { files } }, signal)).checks!;
    assert.deepEqual(ran.map((r) => [r.name, r.status, r.notRun]), [["tier", "passed", undefined], ["broken", "failed", "compile"], ["other-tier", "failed", undefined], ["typed", "passed", undefined]]);
    assert.match(ran[1]!.message, /SyntaxError/);
    assert.match(ran[2]!.page!, /link "Edit project"/);
    assert.doesNotMatch(ran[2]!.page!, /Instructions|Explain why|Error details/);

    const refused = { at: "/", fields: [{ selector: "input[name=email]", value: "a@example.com" }], submit: "button" };
    const unsigned = (await workspace.browse!({ ...request, pages: [], pictures: false, signIn: refused, checks: { files: files.slice(0, 1) } }, AbortSignal.timeout(5 * 60_000))).checks!;
    assert.deepEqual(unsigned.map((r) => [r.name, r.notRun]), [["tier", "sign-in"]]);
  } finally {
    await workspace.dispose();
  }
  assert.deepEqual(containers(id), [], "a container was left behind");
});
