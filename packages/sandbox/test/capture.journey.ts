// Intent: CNV-132 - on real Docker and Conveyor's pinned Playwright image, the capture photographs every listed page of
// a site already running in a confined run container: more than 4 pages, a 9000 px page in slices of at most 4000 px,
// a PHP-style error page (500), a 404, a page that never answers and an outside stylesheet that is refused and listed.
// The site is a made-up node server written here, not a real site. The site still answers afterwards, and nothing is
// left once the run is disposed. Run by hand: npm run test:sandbox.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { checkPng, environment, MAX_SLICE } from "@conveyor/kernel";
import { DockerExecutor } from "@conveyor/sandbox";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";
import { containers } from "./browse-support.ts";

const SERVER = `
const http = require("node:http");
const html = (body) => "<!doctype html><body style='margin:0;font:20px sans-serif'>" + body + "</body>";
http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  if (req.url === "/slow/") return;
  if (req.url === "/tall/") return res.end(html("<div style='height:9000px;background:linear-gradient(#fff,#36c)'>Tall</div>"));
  if (req.url === "/broken/") { res.statusCode = 500; return res.end(html("<b>Fatal error</b>: Uncaught Error: made up in /var/www/web/wp-content/plugins/x.php on line 3")); }
  if (req.url === "/fonts/") return res.end(html("<link rel='stylesheet' href='https://fonts.test.invalid/css'><h1>Fonts</h1>"));
  if (req.url !== "/") { res.statusCode = 404; return res.end(html("<h1>Not found</h1>")); }
  res.end(html("<h1>Made-up home</h1>"));
}).listen(8080);
`;
const PAGES = [["00-home", "/"], ["01-tall", "/tall/"], ["02-broken", "/broken/"], ["03-missing", "/missing/"], ["04-slow", "/slow/"], ["05-fonts", "/fonts/"]]
  .map(([name, path]) => ({ name: name!, path: path! }));

test("every listed page of a running site is captured in full at 1440 px, and the site keeps running", { timeout: 15 * 60_000 }, async () => {
  const repo = scratch("capture-site");
  git(repo, "init", "--quiet", "--initial-branch=main");
  write(repo, { "server.js": SERVER });
  commitAll(repo, "chore: a made-up site");
  const runId = `capture-${process.pid}`;
  const env = environment("node-24", { image: "node:24-slim", setup: [], egress: [], limits: { cpus: 2, memoryMb: 2048, pids: 512 } });
  const workspace = await new DockerExecutor().prepare({ runId, dir: join(scratch("runs"), runId), repo, baseCommit: git(repo, "rev-parse", "HEAD"), environment: env });
  const answers = async () => (await workspace.run(`node -e 'fetch("http://localhost:8080/").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'`, AbortSignal.timeout(30_000))).exitCode === 0;
  try {
    await workspace.setup?.();
    workspace.spawn(["node", "server.js"]);
    for (let i = 0; i < 30 && !(await answers()); i++) await new Promise((r) => setTimeout(r, 500));
    const captured = await workspace.capture!({ pages: PAGES, timeoutMs: 5000 }, AbortSignal.timeout(10 * 60_000));
    const by = (name: string) => captured.pages.find((p) => p.name === name)!;
    assert.deepEqual(captured.pages.map((p) => p.name), PAGES.map((p) => p.name));
    assert.deepEqual(["00-home", "02-broken", "03-missing", "05-fonts"].map((n) => by(n).status), [200, 500, 404, 200]);
    const tall = by("01-tall").pictures;
    assert.equal(tall.length, 3, JSON.stringify(captured.notes));
    for (const picture of tall) {
      const checked = checkPng(picture.png);
      assert.equal(checked.ok, true);
      assert.equal(checked.width, 1440);
      assert.ok(checked.height! <= MAX_SLICE);
    }
    assert.deepEqual(tall.map((p) => p.top), [0, 4000, 8000]);
    assert.match(by("02-broken").phpErrors.join("\n"), /Fatal error: Uncaught Error: made up in .* on line 3/);
    assert.equal(by("03-missing").failed, undefined);
    assert.equal(by("04-slow").status, null);
    assert.ok(by("04-slow").failed);
    assert.deepEqual(by("04-slow").pictures, []);
    assert.deepEqual(by("05-fonts").hosts, ["fonts.test.invalid"]);
    assert.equal(await answers(), true, "the site stopped answering after the capture");
  } finally {
    await workspace.dispose();
  }
  assert.deepEqual(containers(runId), [], "a container was left behind");
});
