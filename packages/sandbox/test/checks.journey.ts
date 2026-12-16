// Intent: FOUN-48 piece 2, on real Docker and the pinned Playwright image: after the pictures, the project's test command
// runs in the app's container with the browser reachable and the app's address given, and the ticket's checks run in the
// browser container, which has no project file; a check that fails on the old version and passes on the new one is proof;
// text that newly overlaps is measured; no container is left behind. The project's tests are a stand-in command that
// only proves the wiring (a real suite needs Playwright in the app's image, which the project's own setup brings).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Artifacts, environment, parseTicket, runBrowser, runChecks, type BrowserSettings } from "@foundry/kernel";
import { DockerExecutor } from "@foundry/sandbox";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { containers } from "./browse-support.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "foundry-checks-app-"));
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "server.js": page("<h1>Retainers</h1>"), "package-lock.json": LOCK });
  commitAll(dir, "chore: start");
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, { "server.js": page("<h1>Retainers</h1><p>Tier: gold</p><p style='position:relative;top:-30px'>Maintained plan</p>") });
  commitAll(dir, "feat: show the tier");
  const head = git(dir, "rev-parse", "HEAD");

  const data = mkdtempSync(join(tmpdir(), "foundry-checks-data-"));
  const executor = new DockerExecutor({ cacheDir: mkdtempSync(join(tmpdir(), "foundry-cache-")) });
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
