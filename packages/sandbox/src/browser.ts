// The browser step's containers. The app runs in the run's own container, which has no way out; the browser is a
// container of its own that shares that container's network and nothing else: no capability, a read-only disk, no
// project file and no sign-in to the forge. It reads one request on stdin and answers on stdout, so nothing it
// writes has a place to stay.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abortable, browserTimeoutMs, MAX_PICTURE_BYTES, VIEWS, type BrowserSettings, type BrowseRequest, type Browsed, type Shot } from "@foundry/kernel";
import { docker, tryDocker } from "./docker.ts";
import { IMAGE_LABEL } from "./images.ts";

/** What the browser container runs: Playwright is installed at /pw in the image built below. */
const SCRIPT = `
import { chromium } from "/pw/node_modules/playwright/index.mjs";
const request = JSON.parse(await new Promise((resolve) => { let text = ""; process.stdin.on("data", (c) => (text += c)); process.stdin.on("end", () => resolve(text)); }));
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const origin = new URL(request.origin);
const offline = request.offline.map((p) => new RegExp(p, "i"));
const internet = await fetch("https://example.com/", { signal: AbortSignal.timeout(3000) }).then(() => true, () => false);
out({ t: "net", internet });
const browser = await chromium.launch({ args: ["--no-sandbox"] });
for (const [view, size] of Object.entries(request.views)) {
  const open = async () => browser.newContext({ viewport: size, locale: "en-CA", timezoneId: "America/Vancouver", reducedMotion: "reduce", colorScheme: "light" });
  const contexts = {};
  const failed = new Set();
  const context = async (signedIn) => {
    if (signedIn in contexts) return contexts[signedIn];
    const made = await open();
    made.on("requestfailed", (r) => { try { const host = new URL(r.url()).hostname; if (host !== origin.hostname) failed.add(host); } catch {} });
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
      const png = await tab.screenshot({ fullPage: true, animations: "disabled", caret: "hide", style: "nextjs-portal{display:none!important}" });
      if (png.length > request.maxBytes) { out({ t: "note", text: page.name + " " + view + ": the picture weighs " + png.length + " bytes, over the cap" }); continue; }
      out({ t: "shot", page: page.name, view, failedHosts: [...failed], offline: offline.some((p) => p.test(text)), png: png.toString("base64") });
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
export async function browserImage(settings: BrowserSettings): Promise<string> {
  const dockerfile = `FROM ${settings.image}\nRUN mkdir /pw && cd /pw && npm install --no-audit --no-fund --no-save playwright@${settings.playwright}\n`;
  const tag = `foundry/browser:${hash(dockerfile)}`;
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
    return await photograph(host, image, request, signal, app.log);
  } finally {
    // Everything the app started ends here; files stay for whatever comes next.
    await host.restart().catch(() => {});
  }
}

async function photograph(host: Host, image: string, request: BrowseRequest, signal: AbortSignal, appLog: string): Promise<Browsed> {
  const { settings } = request;
  const name = `foundry-${host.runId}-browser-${randomBytes(3).toString("hex")}`;
  const dir = join(tmpdir(), `foundry-browser-${randomBytes(6).toString("hex")}`);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "out.jsonl");
  const body = JSON.stringify({
    origin: `http://localhost:${settings.port}`, pages: request.pages, signIn: request.signIn, offline: settings.offline ?? [],
    maxBytes: MAX_PICTURE_BYTES, views: Object.fromEntries(Object.entries(VIEWS).map(([view, width]) => [view, { width, height: view === "phone" ? 844 : 800 }])),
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
        shots.push({ page: event.page, view: event.view, png: Buffer.from(event.png, "base64"), failedHosts: event.failedHosts ?? [], offline: event.offline === true });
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
