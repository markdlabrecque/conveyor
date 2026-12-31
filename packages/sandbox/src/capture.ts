// The capture's browser: every listed page of the running site copy, full page at 1440 px, in Conveyor's own pinned
// Playwright image. Confined as the browser step's is: it shares the run container's network and nothing else, every
// outside host is refused in the browser too, and it neither restarts the app nor touches the tree.
import { randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { abortable, readCapture, tempFolder, CAPTURE_VIEW, CONVEYOR_BROWSER, MAX_SLICE, SITE_URL, type CaptureRequest, type Captured } from "@conveyor/kernel";
import { tryDocker } from "./docker.ts";
import { browserImage, type Host } from "./browser.ts";

const SCRIPT = `
import { chromium } from "/pw/node_modules/playwright/index.mjs";
const request = JSON.parse(await new Promise((resolve) => { let text = ""; process.stdin.on("data", (c) => (text += c)); process.stdin.on("end", () => resolve(text)); }));
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const origin = new URL(request.origin);
const internet = await fetch("https://example.com/", { signal: AbortSignal.timeout(3000) }).then(() => true, () => false);
out({ t: "net", internet });
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const context = await browser.newContext({ viewport: request.view, locale: "en-CA", timezoneId: "America/Vancouver", reducedMotion: "reduce", colorScheme: "light" });
let hosts = new Set();
await context.route("**", (route) => {
  let url;
  try { url = new URL(route.request().url()); } catch { return route.abort("blockedbyclient"); }
  if (url.origin === origin.origin || !/^https?:$/.test(url.protocol)) return route.continue();
  hosts.add(url.hostname);
  return route.abort("blockedbyclient");
});
const first = (error) => String(error?.message ?? error).split("\\n")[0];
for (const page of request.pages) {
  hosts = new Set();
  const tab = await context.newPage();
  const at = origin.origin + page.path;
  const said = { t: "page", name: page.name, path: page.path, status: null, text: "", pictures: [] };
  try {
    // Once to warm the site's caches, then again for the picture.
    await tab.goto(at, { waitUntil: "load", timeout: request.timeoutMs }).catch(() => {});
    let response;
    try {
      response = await tab.goto(at, { waitUntil: "load", timeout: request.timeoutMs });
      if (!response) said.failed = "the page gave no response";
    } catch (error) {
      said.failed = first(error);
    }
    if (response) {
      said.status = response.status();
      await tab.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      said.text = (await tab.innerText("body").catch(() => "")).slice(0, 200000);
      const height = await tab.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0));
      for (let y = 0; y < Math.max(height, 1); y += request.maxSlice) {
        const clip = { x: 0, y, width: request.view.width, height: Math.min(request.maxSlice, Math.max(height, 1) - y) };
        const png = await tab.screenshot({ fullPage: true, animations: "disabled", caret: "hide", clip });
        said.pictures.push({ top: y, png: png.toString("base64") });
      }
    }
  } catch (error) {
    out({ t: "note", text: page.name + ": " + first(error) });
  } finally {
    said.hosts = [...hosts];
    out(said);
    await tab.close().catch(() => {});
  }
}
await browser.close();
`;

export type CaptureHost = Pick<Host, "runId" | "container" | "labels" | "confined">;

/** Photographs every page of the request from the site already running in the host's container. */
export async function capture(host: CaptureHost, request: CaptureRequest, signal: AbortSignal): Promise<Captured> {
  const image = await abortable(browserImage(CONVEYOR_BROWSER), signal);
  const timeoutMs = request.timeoutMs ?? 60_000;
  const name = `conveyor-${host.runId}-capture-${randomBytes(3).toString("hex")}`;
  const dir = tempFolder("capture");
  const file = join(dir, "out.jsonl");
  const body = JSON.stringify({
    origin: request.origin ?? SITE_URL, pages: request.pages, timeoutMs, maxSlice: MAX_SLICE,
    view: { width: CAPTURE_VIEW.width, height: CAPTURE_VIEW.height },
  });
  // Two visits and the pictures for each page, and a start: what is not done by then comes back as not answered.
  const budget = AbortSignal.any([signal, AbortSignal.timeout(Math.max(300_000, request.pages.length * 3 * timeoutMs + 120_000))]);
  try {
    const ran = await tryDocker([
      "run", "--rm", "--interactive", "--name", name, ...host.labels, ...host.confined, "--user", "1000:1000", "--read-only",
      "--tmpfs", "/tmp:mode=1777,size=512m", "--shm-size", "512m", "--env", "HOME=/tmp", "--memory", "2g", "--memory-swap", "2g", "--pids-limit", "512",
      "--network", `container:${host.container}`,
      "--entrypoint", "node", image, "--input-type=module", "--eval", SCRIPT,
    ], { input: body, signal: budget, stdoutFile: file }).catch((error) => {
      signal.throwIfAborted();
      return { code: 124, stdout: "", stderr: `the capture was stopped at its time limit (${(error as Error).message})` };
    });
    const captured = readCapture(await readFile(file, "utf8").catch(() => ""), request.pages);
    if (ran.code !== 0) captured.notes.push(`the capture's browser stopped with exit code ${ran.code}: ${ran.stderr.trim().slice(-1500)}`);
    return captured;
  } finally {
    await tryDocker(["rm", "--force", name]);
    await rm(dir, { recursive: true, force: true });
  }
}
