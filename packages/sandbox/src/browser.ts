// The browser step's containers. The app runs in the run's own container, which has no way out; the browser is a
// container of its own that shares that container's network and nothing else: no capability, a read-only disk, no
// project file and no sign-in to the forge. It reads one request on stdin and answers on stdout, so nothing it
// writes has a place to stay.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { abortable, browserTimeoutMs, parseJunit, tempFolder, MAX_PAGE_TEXT, MAX_PICTURE_BYTES, VIEWS, type BrowserSettings, type BrowseRequest, type Browsed, type CheckResult, type Shot, type TestRun } from "@conveyor/kernel";
import { docker, tryDocker } from "./docker.ts";
import { IMAGE_LABEL } from "./images.ts";

/** What the browser container runs: Playwright is installed at /pw in the image built below. */
const SCRIPT = `
import { chromium } from "/pw/node_modules/playwright/index.mjs";
const request = JSON.parse(await new Promise((resolve) => { let text = ""; process.stdin.on("data", (c) => (text += c)); process.stdin.on("end", () => resolve(text)); }));
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const origin = new URL(request.origin);
const optional = new Set(request.optionalHosts);
const offline = request.offline.map((p) => new RegExp(p, "i"));
const internet = await fetch("https://example.com/", { signal: AbortSignal.timeout(3000) }).then(() => true, () => false);
out({ t: "net", internet });
const browser = await chromium.launch({ args: ["--no-sandbox"] });
// What a page says of itself, measured in the page: text that sits over other text, and whether it scrolls sideways.
const measure = () => {
  const lines = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node && lines.length < 400; node = walker.nextNode()) {
    const text = node.textContent.replace(/\\s+/g, " ").trim();
    const el = node.parentElement;
    if (!text || !el) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) if (r.width > 2 && r.height > 2) lines.push({ text: text.slice(0, 30), x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height, node });
  }
  const found = new Set();
  for (let i = 0; i < lines.length && found.size < 20; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i], b = lines[j];
      if (a.node === b.node) continue;
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (w > 2 && h > 2 && w * h > 0.3 * Math.min(a.w * a.h, b.w * b.h)) found.add([a.text, b.text].sort().map((t) => '"' + t + '"').join(" over "));
    }
  }
  return { sideways: document.documentElement.scrollWidth > innerWidth + 1, overlaps: [...found] };
};
for (const [view, size] of Object.entries(request.pictures === false ? {} : request.views)) {
  const open = async () => browser.newContext({ viewport: size, locale: "en-CA", timezoneId: "America/Vancouver", reducedMotion: "reduce", colorScheme: "light" });
  const contexts = {};
  const failed = new Set();
  const context = async (signedIn) => {
    if (signedIn in contexts) return contexts[signedIn];
    const made = await open();
    made.on("requestfailed", (r) => { try { const host = new URL(r.url()).hostname; if (host !== origin.hostname && !optional.has(host)) failed.add(host); } catch {} });
    if (signedIn) {
      const page = await made.newPage();
      try {
        await page.goto(origin.origin + request.signIn.at, { waitUntil: "load", timeout: 90000 });
        for (const f of request.signIn.fields) await page.fill(f.selector, f.value);
        await page.click(request.signIn.submit);
        const at = new URL(origin.origin + request.signIn.at).pathname;
        await page.waitForURL((u) => u.pathname !== at, { timeout: 60000 });
      } catch (error) {
        out({ t: "note", text: "the test sign-in did not work (" + String(error.message).split("\\n")[0] + ")" });
        await made.close();
        return (contexts[signedIn] = null);
      }
      await page.close();
    }
    return (contexts[signedIn] = made);
  };
  for (const page of request.pages) {
    const made = await context(page.signIn);
    if (!made) continue;
    failed.clear();
    const tab = await made.newPage();
    try {
      await tab.goto(origin.origin + page.address, { waitUntil: "load", timeout: 90000 });
      await tab.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      await tab.waitForTimeout(1500);
      const text = await tab.innerText("body").catch(() => "");
      const measured = await tab.evaluate(measure).catch(() => undefined);
      const said = view === "desktop" ? await tab.locator("body").ariaSnapshot().catch(() => "") : "";
      const png = await tab.screenshot({ fullPage: true, animations: "disabled", caret: "hide", style: "nextjs-portal{display:none!important}" });
      if (png.length > request.maxBytes) { out({ t: "note", text: page.name + " " + view + ": the picture weighs " + png.length + " bytes, over the cap" }); continue; }
      out({ t: "shot", page: page.name, view, failedHosts: [...failed], offline: offline.some((p) => p.test(text)), measure: measured, ...(said && { text: said.slice(0, request.maxText) }), png: png.toString("base64") });
    } catch (error) {
      out({ t: "note", text: page.name + " " + view + ": " + String(error.message).split("\\n")[0] });
    } finally {
      await tab.close().catch(() => {});
    }
  }
  for (const made of Object.values(contexts)) await made?.close();
}
await browser.close();
`;

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The pinned Playwright image with the matching npm package added, so that the script has a module to load. Built once. */
export async function browserImage(settings: Pick<BrowserSettings, "image" | "playwright">): Promise<string> {
  const dockerfile = `FROM ${settings.image}\nRUN mkdir /pw && cd /pw && npm install --no-audit --no-fund --no-save playwright@${settings.playwright} @playwright/test@${settings.playwright}\n`;
  const tag = `conveyor/browser:${hash(dockerfile)}`;
  if ((await tryDocker(["image", "inspect", tag])).code === 0) return tag;
  await docker(["buildx", "build", "--builder", "default", "--provenance=false", "--load", "--label", IMAGE_LABEL, "--tag", tag, "-"], { input: dockerfile });
  return tag;
}

/** What the executor gives the browser step: the run's container, and ways into it. */
export interface Host {
  runId: string;
  container: string;
  labels: string[];
  confined: string[];
  run(command: string, signal: AbortSignal): Promise<{ exitCode: number; output: string }>;
  spawn(args: string[]): ChildProcessWithoutNullStreams;
  restart(): Promise<void>;
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const POLL = `const u=process.argv[1],end=Date.now()+Number(process.argv[2]);(async()=>{while(Date.now()<end){try{if((await fetch(u)).ok)process.exit(0)}catch{}await new Promise(r=>setTimeout(r,500))}process.exit(1)})()`;

export async function browse(host: Host, request: BrowseRequest, signal: AbortSignal): Promise<Browsed> {
  const { settings } = request;
  const none = (reason: string, notes: string[] = []): Browsed => ({ started: false, reason, shots: [], notes });
  const image = await abortable(browserImage(settings), signal);
  const app: { log: string; exited: number | null | undefined; child?: ChildProcessWithoutNullStreams } = { log: "", exited: undefined };
  try {
    for (const command of settings.prepare ?? []) {
      const { exitCode, output } = await host.run(command, signal);
      if (exitCode !== 0) return none(`"${command}" exited ${exitCode}: ${output.trim().slice(-1500)}`);
    }
    const child = host.spawn(["sh", "-c", settings.start]);
    app.child = child;
    const collect = (chunk: Buffer) => { app.log = (app.log + chunk.toString("utf8")).slice(-6000); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const ended = new Promise<void>((resolve) => child.on("close", (code) => { app.exited = code; resolve(); }));
    const url = `http://localhost:${settings.port}${settings.ready}`;
    const waiting = new AbortController();
    const forward = () => waiting.abort(signal.reason);
    signal.addEventListener("abort", forward, { once: true });
    const ms = browserTimeoutMs(settings);
    const ready = host.run(`node -e ${quote(POLL)} ${quote(url)} ${ms}`, waiting.signal).then((r) => r.exitCode === 0, () => false);
    const first = await Promise.race([ready.then((ok) => (ok ? "ready" : "late")), ended.then(() => "exited")]);
    signal.removeEventListener("abort", forward);
    signal.throwIfAborted();
    if (first !== "ready") {
      waiting.abort(new Error("stopped"));
      return none(first === "exited" ? `the app stopped with exit code ${app.exited}: ${app.log.trim().slice(-1500)}` : `the app did not answer at ${settings.ready} within ${settings.startTimeout ?? "4m"}: ${app.log.trim().slice(-1500)}`);
    }
    const seen: Browsed = request.pictures === false ? { started: true, reason: app.log.trim().slice(-500), shots: [], notes: [] } : await photograph(host, image, request, signal, app.log);
    // The same app, after the pictures: the project's tests, then the ticket's checks. Neither blocks a picture already taken.
    if (request.tests) seen.tests = await runTests(host, image, request.tests, settings.port, signal, seen.notes);
    if (request.checks) seen.checks = await runCheckFiles(host, image, request, signal, seen.notes);
    return seen;
  } finally {
    // Everything the app started ends here; files stay for whatever comes next.
    await host.restart().catch(() => {});
  }
}

async function photograph(host: Host, image: string, request: BrowseRequest, signal: AbortSignal, appLog: string): Promise<Browsed> {
  const { settings } = request;
  const name = `conveyor-${host.runId}-browser-${randomBytes(3).toString("hex")}`;
  const dir = tempFolder("browser");
  const file = join(dir, "out.jsonl");
  const body = JSON.stringify({
    origin: `http://localhost:${settings.port}`, pages: request.pages, signIn: request.signIn, offline: settings.offline ?? [], optionalHosts: settings.optionalHosts ?? [],
    maxBytes: MAX_PICTURE_BYTES, maxText: MAX_PAGE_TEXT + 1, views: Object.fromEntries(Object.entries(VIEWS).map(([view, width]) => [view, { width, height: view === "phone" ? 844 : 800 }])),
  });
  const budget = AbortSignal.any([signal, AbortSignal.timeout(600_000)]);
  try {
    const ran = await tryDocker([
      "run", "--rm", "--interactive", "--name", name, ...host.labels, ...host.confined, "--user", "1000:1000", "--read-only",
      "--tmpfs", "/tmp:mode=1777,size=512m", "--shm-size", "512m", "--env", "HOME=/tmp", "--memory", "2g", "--memory-swap", "2g", "--pids-limit", "512",
      // The app container's network: no address of its own and no way out but that container's.
      "--network", `container:${host.container}`,
      "--entrypoint", "node", image, "--input-type=module", "--eval", SCRIPT,
    ], { input: body, signal: budget, stdoutFile: file }).catch((error) => {
      // The step's own signal ending is not ours to absorb. Only this container's own 10 minutes are: the pictures it
      // had taken stay, and the rest is said to be missing, since a slow browser says nothing about the app.
      signal.throwIfAborted();
      return { code: 124, stdout: "", stderr: `the browser was stopped after 10 minutes (${(error as Error).message})` };
    });
    const shots: Shot[] = [];
    const notes: string[] = [];
    let internet = false;
    for (const line of (await readFile(file, "utf8").catch(() => "")).split("\n")) {
      if (!line.trim()) continue;
      let event: { t: string; [k: string]: any };
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.t === "net") internet = event.internet === true;
      else if (event.t === "note") notes.push(String(event.text));
      else if (event.t === "shot") {
        shots.push({ page: event.page, view: event.view, png: Buffer.from(event.png, "base64"), failedHosts: event.failedHosts ?? [], offline: event.offline === true, ...(event.measure && { measure: event.measure }), ...(typeof event.text === "string" && { text: event.text }) });
      }
    }
    if (internet) throw new Error("the browser container reached the internet, which no container may");
    if (ran.code !== 0 && !shots.length) return { started: true, reason: `the browser stopped with exit code ${ran.code}: ${ran.stderr.trim().slice(-1500)}`, shots, notes };
    return { started: true, reason: appLog.trim().slice(-500), shots, notes };
  } finally {
    await tryDocker(["rm", "--force", name]);
    await rm(dir, { recursive: true, force: true });
  }
}

const WS_PORT = 39322;
/** A TCP connect that answers once something listens. */
const LISTEN = `const net=require("net"),end=Date.now()+Number(process.argv[2]);(function t(){const s=net.connect(Number(process.argv[1]),"127.0.0.1");s.on("connect",()=>{s.destroy();process.exit(0)});s.on("error",()=>{s.destroy();Date.now()<end?setTimeout(t,300):process.exit(1)})})()`;

/**
 * Playwright opens one browser for each test worker, half as many workers as this computer has processors, and a browser is
 * about 100 processes and threads and 250 MB (the Registry's tests with 8 workers: 756 and over 2 GB). At a limit a browser
 * cannot start or is ended, and the tests in it fail through no fault of the app.
 */
const PW_PIDS = 4096;
const PW_MEMORY = "6g";

/** Why the browser server's container cannot be relied on: it stopped, or its own limits ended or refused a process. Read from the container, never from what a test says. */
export async function lostBrowser(name: string): Promise<string | null> {
  const state = await tryDocker(["inspect", "--format", "{{.State.Running}} {{.State.ExitCode}}", name]);
  const [running, code] = state.stdout.trim().split(" ");
  if (state.code === 0 && running !== "true") return `the browser server stopped with exit code ${code}`;
  const held = await tryDocker(["exec", name, "sh", "-c", "cat /sys/fs/cgroup/pids.events /sys/fs/cgroup/pids/pids.events 2>/dev/null | sed -n 's/^max /refused /p'; cat /sys/fs/cgroup/memory.events /sys/fs/cgroup/memory/memory.oom_control 2>/dev/null | grep '^oom_kill '; true"]);
  if (held.code !== 0) return "the browser server's container could not start one more process";
  const hits = (word: string) => Number(new RegExp(`^${word} (\\d+)$`, "m").exec(held.stdout)?.[1] ?? 0);
  if (hits("refused")) return `the browser server reached its limit of processes, and ${hits("refused")} were refused`;
  if (hits("oom_kill")) return `the browser server ran out of memory, and ${hits("oom_kill")} of its processes were ended`;
  return null;
}

/**
 * The project's own tests, run as the project runs them but in the app's container, which has the app on its own
 * network: the browser is a container beside it that serves Playwright on that same network, and the test runner
 * connects to it (PW_TEST_CONNECT_WS_ENDPOINT). The app has just been started, so its fake data is as it begins.
 */
async function runTests(host: Host, image: string, tests: { run: string; report: string }, port: number, signal: AbortSignal, notes: string[]): Promise<TestRun> {
  const name = `conveyor-${host.runId}-pw-${randomBytes(3).toString("hex")}`;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(900_000)]);
  try {
    const server = await tryDocker([
      "run", "--detach", "--name", name, ...host.labels, ...host.confined, "--user", "1000:1000", "--read-only",
      "--tmpfs", "/tmp:mode=1777,size=512m", "--shm-size", "512m", "--env", "HOME=/tmp", "--memory", PW_MEMORY, "--memory-swap", PW_MEMORY, "--pids-limit", String(PW_PIDS),
      "--network", `container:${host.container}`,
      "--entrypoint", "node", image, "/pw/node_modules/playwright/cli.js", "run-server", "--port", String(WS_PORT), "--host", "127.0.0.1",
    ], { signal });
    if (server.code !== 0) {
      notes.push(`the browser server for the project's tests did not start: ${server.stderr.trim().slice(-300)}`);
      return { exitCode: 127, output: "the browser server did not start", report: null, lost: "the browser server did not start" };
    }
    const up = await host.run(`node -e ${quote(LISTEN)} ${WS_PORT} 30000`, signal);
    if (up.exitCode !== 0) return { exitCode: 127, output: "the browser server did not answer", report: null, lost: "the browser server did not answer" };
    await host.run(`rm -f -- ${quote(tests.report)}`, signal);
    const ran = await host.run(`PW_TEST_CONNECT_WS_ENDPOINT=ws://127.0.0.1:${WS_PORT}/ E2E_BASE_URL=http://localhost:${port} CI=1 sh -c ${quote(tests.run)}`, budget);
    const text = await host.run(`cat -- ${quote(tests.report)}`, signal);
    const lost = await lostBrowser(name);
    return { exitCode: ran.exitCode, output: ran.output.slice(-8000), report: text.exitCode === 0 ? parseJunit(text.output) : null, ...(lost && { lost }) };
  } catch (error) {
    signal.throwIfAborted();
    notes.push(`the project's tests were stopped: ${(error as Error).message.split("\n")[0]}`);
    return { exitCode: 124, output: "stopped", report: null };
  } finally {
    await tryDocker(["rm", "--force", name]);
  }
}

/** What runs in the checks' container: writes the checks to its own memory-backed folder, signs in if asked, runs them, and says what each did. */
const CHECKS_SCRIPT = `
import { chromium } from "/pw/node_modules/playwright/index.mjs";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const request = JSON.parse(await new Promise((resolve) => { let text = ""; process.stdin.on("data", (c) => (text += c)); process.stdin.on("end", () => resolve(text)); }));
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const dir = "/pw/checks";
const origin = new URL(request.origin).origin;
let state = "";
if (request.signIn) {
  try {
    const browser = await chromium.launch({ args: ["--no-sandbox"] });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin + request.signIn.at, { waitUntil: "load", timeout: 60000 });
    for (const f of request.signIn.fields) await page.fill(f.selector, f.value);
    await page.click(request.signIn.submit);
    const at = new URL(origin + request.signIn.at).pathname;
    await page.waitForURL((u) => u.pathname !== at, { timeout: 60000 });
    await context.storageState({ path: "/tmp/state.json" });
    state = "/tmp/state.json";
    await browser.close();
  } catch (error) {
    out({ t: "note", text: "the test sign-in did not work for the checks (" + String(error.message).split("\\n")[0] + ")" });
    for (const name of request.only ?? request.files.map((f) => f.name)) out({ t: "check", result: { name, status: "failed", message: "", notRun: "sign-in" } });
    process.exit(0);
  }
}
// Saved as TypeScript, which plain JavaScript also is: a check that carries types runs as it was written.
for (const file of request.files) writeFileSync(dir + "/" + file.name + ".spec.mts", file.source);
writeFileSync(dir + "/playwright.config.mjs", "export default " + JSON.stringify({
  testDir: dir, testMatch: "*.spec.mts", outputDir: "/tmp/results", retries: 0, workers: 1, timeout: 30000, reporter: [["json", { outputFile: "/tmp/report.json" }]],
  use: { baseURL: origin, viewport: { width: 1280, height: 800 }, locale: "en-CA", timezoneId: "America/Vancouver", reducedMotion: "reduce", ...(state && { storageState: state }) },
}));
const plain = (text) => String(text).replace(/\\u001b\\[[0-9;]*m/g, "");
// Of Playwright's own account of a failure, only what the page said: the rest of the file asks its reader to do things.
const pageOf = (result) => {
  const found = (result.attachments ?? []).find((a) => a.name === "error-context");
  if (!found) return "";
  try {
    const text = found.path ? readFileSync(found.path, "utf8") : Buffer.from(found.body, "base64").toString("utf8");
    return /# Page snapshot\\s+\`\`\`yaml\\n([\\s\\S]*?)\\n\`\`\`/.exec(text)?.[1]?.slice(0, request.maxText) ?? "";
  } catch { return ""; }
};
// One run to a check: one that cannot be read as a test, or that takes the runner down, leaves the others' results alone.
for (const name of request.only ?? request.files.map((f) => f.name)) {
  rmSync("/tmp/report.json", { force: true });
  const child = spawn("node", ["/pw/node_modules/@playwright/test/cli.js", "test", "--config", dir + "/playwright.config.mjs", "/" + name + "\\.spec\\.mts$"], { stdio: ["ignore", "ignore", "pipe"], cwd: dir });
  let err = "";
  child.stderr.on("data", (c) => (err += c));
  await new Promise((resolve) => child.on("close", resolve));
  let report;
  try { report = JSON.parse(readFileSync("/tmp/report.json", "utf8")); } catch {
    out({ t: "note", text: name + ": the check gave no report: " + err.trim().slice(-300) });
    out({ t: "check", result: { name, status: "failed", message: plain(err.trim().slice(-300)), notRun: "stopped" } });
    continue;
  }
  const tests = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) tests.push(...(spec.tests ?? []));
    for (const s of suite.suites ?? []) walk(s);
  };
  for (const s of report.suites ?? []) walk(s);
  const bad = tests.flatMap((t) => t.results ?? []).find((r) => r.status === "failed" || r.status === "timedOut" || r.status === "interrupted");
  if (!tests.length) {
    const why = plain(report.errors?.[0]?.message ?? (err.trim() || "no test was found in it")).slice(0, 600);
    out({ t: "check", result: { name, status: "failed", message: why, notRun: "compile" } });
  } else if (bad) {
    out({ t: "check", result: { name, status: "failed", message: plain(bad.error?.message ?? bad.status).slice(0, 600), page: pageOf(bad) } });
  } else out({ t: "check", result: { name, status: tests.every((t) => t.status === "skipped") ? "skipped" : "passed", message: "" } });
}
`;

async function runCheckFiles(host: Host, image: string, request: BrowseRequest, signal: AbortSignal, notes: string[]): Promise<CheckResult[]> {
  const name = `conveyor-${host.runId}-checks-${randomBytes(3).toString("hex")}`;
  const dir = tempFolder("checks");
  const file = join(dir, "out.jsonl");
  const body = JSON.stringify({ origin: `http://localhost:${request.settings.port}`, signIn: request.signIn, files: request.checks!.files, only: request.checks!.only, maxText: MAX_PAGE_TEXT + 1 });
  const budget = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
  try {
    // The checks arrive on stdin and live in a memory-backed folder: the container has no project file and keeps nothing.
    const ran = await tryDocker([
      "run", "--rm", "--interactive", "--name", name, ...host.labels, ...host.confined, "--user", "1000:1000", "--read-only",
      "--tmpfs", "/tmp:mode=1777,size=256m", "--tmpfs", "/pw/checks:mode=1777,size=16m", "--shm-size", "512m", "--env", "HOME=/tmp", "--memory", "2g", "--memory-swap", "2g", "--pids-limit", "512",
      "--network", `container:${host.container}`,
      "--entrypoint", "node", image, "--input-type=module", "--eval", CHECKS_SCRIPT,
    ], { input: body, signal: budget, stdoutFile: file }).catch((error) => {
      signal.throwIfAborted();
      return { code: 124, stdout: "", stderr: `the checks were stopped after 5 minutes (${(error as Error).message})` };
    });
    const results = new Map<string, CheckResult>();
    for (const line of (await readFile(file, "utf8").catch(() => "")).split("\n")) {
      try {
        const event = JSON.parse(line) as { t: string; text?: string; result?: CheckResult };
        if (event.t === "note") notes.push(String(event.text));
        else if (event.t === "check" && event.result) results.set(event.result.name, event.result);
      } catch { /* a line that is not ours */ }
    }
    const asked = request.checks!.only ?? request.checks!.files.map((f) => f.name);
    if (asked.some((n) => !results.has(n))) notes.push(`the checks did not all answer (exit code ${ran.code}): ${ran.stderr.trim().slice(-300)}`);
    return asked.map((n) => results.get(n) ?? { name: n, status: "failed" as const, message: "", notRun: "stopped" as const });
  } finally {
    await tryDocker(["rm", "--force", name]);
    await rm(dir, { recursive: true, force: true });
  }
}
