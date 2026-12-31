// Full-page pictures of every page a site project lists, taken from the run's copy of the site. Pure: the sandbox runs
// the browser, and this reads the page list and what the browser said.
import type { Artifacts } from "./artifacts.ts";
import type { AgentPicture } from "./backends.ts";
import { SHOWN_LIMIT } from "./browse.ts";
import { canonical } from "./canonical.ts";
import { git } from "./git.ts";
import { checkPng, decode, differ } from "./png.ts";
import { pageProblems, PAGE_LIST, type Page } from "./preflight.ts";
import { redact } from "./rules.ts";
import type { Json } from "./types.ts";

/** Conveyor's own pinned browser: a site project names none. */
export const CONVEYOR_BROWSER = {
  image: "mcr.microsoft.com/playwright:v1.59.1-noble@sha256:b0ab6f3cb99aa7803adbc14d9027ec1785fc6e433b97e134e0f8fe61683b6b53",
  playwright: "1.59.1",
} as const;

/** The capture's own view, apart from the browser step's VIEWS. */
export const CAPTURE_VIEW = { name: "full-1440", width: 1440, height: 900, label: "full page, 1440 px wide" } as const;

/** The tallest one picture may be; a taller page is stored as several. */
export const MAX_SLICE = 4000;

export interface CaptureRequest {
  pages: Page[];
  /** Where the site answers; SITE_URL when not set. */
  origin?: string;
  /** The most one visit may take, in milliseconds; 60000 when not set. */
  timeoutMs?: number;
}

export interface CapturePicture { png: Buffer; top: number; width: number; height: number }

export interface CapturedPage {
  name: string;
  path: string;
  /** The HTTP status of the second visit; null when the page did not load. */
  status: number | null;
  /** Why the page did not load: no response or a timeout. */
  failed?: string;
  /** Top to bottom, each at most MAX_SLICE tall. */
  pictures: CapturePicture[];
  phpErrors: string[];
  /** Outside hosts the page asked for, all of them refused. */
  hosts: string[];
}

export interface Captured { pages: CapturedPage[]; notes: string[] }

const PHP_ERROR = [
  /\b(?:PHP )?Fatal error\b/i,
  /\b(?:PHP )?Parse error\b/i,
  /\bWarning:.*\bin \S+ on line \d+/i,
  /There has been a critical error on this website/i,
];
const MAX_PHP_ERRORS = 20;

/** The lines of a page's visible text that show a PHP error, secrets redacted. */
export function phpErrors(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => PHP_ERROR.some((p) => p.test(line)))
    .slice(0, MAX_PHP_ERRORS).map((line) => redact(line).slice(0, 500));
}

/** The page list at a commit, or an error naming every problem with it. */
export async function capturePagesAt(repository: string, commit: string): Promise<Page[]> {
  const text = await git(repository, "show", `${commit}:${PAGE_LIST}`).catch(() => null);
  const { problems, pages } = pageProblems(text);
  if (problems.length) throw new Error(problems.join("; "));
  return pages;
}

/** What the browser script wrote, one JSON line each, read against the list it was given. */
export function readCapture(jsonl: string, pages: Page[]): Captured {
  const notes: string[] = [];
  const seen = new Map<string, CapturedPage>();
  let internet = false;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let event: { t: string; [k: string]: any };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.t === "net") internet = event.internet === true;
    else if (event.t === "note") notes.push(String(event.text));
    else if (event.t === "page") {
      const page = pages.find((p) => p.name === event.name);
      if (!page) continue;
      const pictures: CapturePicture[] = [];
      for (const [i, shot] of (Array.isArray(event.pictures) ? event.pictures : []).entries()) {
        const png = Buffer.from(String(shot.png ?? ""), "base64");
        const checked = checkPng(png);
        const where = `${page.name} picture ${i + 1}`;
        if (!checked.ok) notes.push(`${where}: ${checked.reason}`);
        else if (checked.height! > MAX_SLICE || checked.width! > CAPTURE_VIEW.width) notes.push(`${where}: ${checked.width} by ${checked.height} is over ${CAPTURE_VIEW.width} by ${MAX_SLICE}`);
        else pictures.push({ png, top: Number(shot.top) || 0, width: checked.width!, height: checked.height! });
      }
      const status = typeof event.status === "number" ? event.status : null;
      const failed = typeof event.failed === "string" ? event.failed : status === null ? "the page gave no response" : undefined;
      seen.set(page.name, {
        ...page, status, ...(failed !== undefined && { failed }), pictures,
        phpErrors: phpErrors(String(event.text ?? "")), hosts: [...new Set<string>((event.hosts ?? []).map(String))].sort(),
      });
    }
  }
  if (internet) throw new Error("the capture's browser reached the internet, which no container may");
  return {
    pages: pages.map((p) => seen.get(p.name) ?? { ...p, status: null, failed: "the browser gave no answer", pictures: [], phpErrors: [], hosts: [] }),
    notes,
  };
}

/** A page as a capture step hands it on: its pictures are run artifacts, named by their sha256. */
export interface CaptureOutputPage {
  name: string;
  path: string;
  status: number | null;
  failed?: string;
  phpErrors: string[];
  hosts: string[];
  pictures: { artifact: string; top: number; width: number; height: number }[];
}

/** One page of a capture beside the same page of the capture it compares with. */
export interface CapturePair { name: string; path: string; differs: boolean; reasons: string[] }

export interface CaptureOutput {
  pages: CaptureOutputPage[];
  notes: string[];
  /** The capture step compared with, and what each page came to: only on a capture with `compare`. */
  compared?: string;
  pairs?: CapturePair[];
  /** The names of the pages that differ. */
  changed?: string[];
  /** Whether any pair differs. */
  differs?: boolean;
}

export type CaptureResult = { status: "succeeded"; output: Json } | { status: "failed"; output: Json; error: string };

/**
 * Photographs the pages and keeps the pictures. Without `before` this is the baseline, and any page that did not load
 * fails it. With `before`, each page is paired with the same page of that capture; a page that did not load is then
 * recorded as differing, and the step still succeeds.
 */
export async function runCapture(options: {
  workspace: { capture?(request: CaptureRequest, signal: AbortSignal): Promise<Captured> };
  pages: Page[]; artifacts: Artifacts; runId: string; signal: AbortSignal;
  before?: { step: string; output: CaptureOutput };
}): Promise<CaptureResult> {
  const { workspace, pages, artifacts, runId, signal, before } = options;
  if (!workspace.capture) throw new Error("this executor cannot photograph a site; run it with the Docker executor");
  const captured = await workspace.capture({ pages }, signal);
  const out: CaptureOutputPage[] = [];
  for (const page of captured.pages) {
    const pictures = [];
    for (const { png, top, width, height } of page.pictures) pictures.push({ artifact: await artifacts.writeBytes(runId, png), top, width, height });
    out.push({
      name: page.name, path: page.path, status: page.status, ...(page.failed !== undefined && { failed: page.failed }),
      phpErrors: page.phpErrors, hosts: page.hosts, pictures,
    });
  }
  if (!before) {
    const output = { pages: out, notes: captured.notes } as unknown as Json;
    const failed = out.filter((p) => p.failed !== undefined);
    if (failed.length) return { status: "failed", output, error: `pages did not load in the baseline: ${failed.map((p) => `${p.name}: ${p.failed}`).join("; ")}` };
    return { status: "succeeded", output };
  }
  const pairs: CapturePair[] = [];
  for (const [i, now] of captured.pages.entries()) {
    const was = before.output.pages.find((p) => p.name === now.name);
    const reasons = was ? await pageDifferences(was, now, (name) => artifacts.readBytes(runId, name)) : [`it was not in ${before.step}`];
    pairs.push({ name: now.name, path: out[i]!.path, differs: reasons.length > 0, reasons });
  }
  const output: CaptureOutput = {
    pages: out, notes: captured.notes, compared: before.step, pairs, changed: pairs.filter((p) => p.differs).map((p) => p.name),
    differs: pairs.some((p) => p.differs),
  };
  return { status: "succeeded", output: output as unknown as Json };
}

/**
 * Both pictures of every part of each pair that differs, before then after, read back for an agent to look at. A part
 * that is missing on one side, or too large to show, is named and not attached.
 */
export async function capturePictures(artifacts: Artifacts, runId: string, after: unknown, before: unknown): Promise<AgentPicture[]> {
  const now = after as Partial<CaptureOutput> | null, was = before as Partial<CaptureOutput> | null;
  const out: AgentPicture[] = [];
  for (const pair of (now?.pairs ?? []).filter((p) => p.differs)) {
    const sides = { before: was?.pages?.find((p) => p.name === pair.name)?.pictures ?? [], after: now?.pages?.find((p) => p.name === pair.name)?.pictures ?? [] };
    const n = Math.max(sides.before.length, sides.after.length);
    for (let i = 0; i < n; i++) {
      for (const side of ["before", "after"] as const) {
        const ref = sides[side][i];
        const name = `${pair.name}, part ${i + 1} of ${n}, ${side} the update`;
        const fits = !!ref && ref.width <= SHOWN_LIMIT.side && ref.height <= SHOWN_LIMIT.side;
        const read = fits ? await artifacts.readBytes(runId, ref.artifact).catch(() => undefined) : undefined;
        const png = read && read.length <= SHOWN_LIMIT.bytes ? read : undefined;
        const why = !ref ? "which is missing" : !fits || read ? "which is too large" : "which could not be read";
        out.push({ label: png ? `Picture: ${name}.` : `Not attached: ${name}, ${why}.`, artifact: ref?.artifact ?? "", ...(png && { png }) });
      }
    }
  }
  return out;
}

const pictures = (n: number) => `${n} picture${n === 1 ? "" : "s"}`;

/** Why a page differs from what it was, in short sentences; none when it is the same. */
async function pageDifferences(was: CaptureOutputPage, now: CapturedPage, read: (artifact: string) => Promise<Buffer>): Promise<string[]> {
  const reasons: string[] = [];
  if (now.failed !== undefined && now.failed !== was.failed) reasons.push(`did not load: ${now.failed}`);
  else if (now.failed === undefined && was.failed !== undefined) reasons.push("loads now, and did not before");
  if (now.status !== was.status) reasons.push(`its status was ${was.status ?? "none"} and is ${now.status ?? "none"}`);
  if (canonical(now.phpErrors) !== canonical(was.phpErrors)) {
    reasons.push(now.phpErrors.length ? `it shows PHP errors: ${now.phpErrors.join(" | ")}` : "its PHP errors are gone");
  }
  if (now.pictures.length !== was.pictures.length) reasons.push(`it took ${pictures(was.pictures.length)} and takes ${now.pictures.length}`);
  else {
    now.pictures.forEach((p, i) => {
      const w = was.pictures[i]!;
      if (p.width !== w.width || p.height !== w.height) reasons.push(`picture ${i + 1} was ${w.width} by ${w.height} and is ${p.width} by ${p.height}`);
    });
  }
  if (reasons.length) return reasons;
  for (const [i, p] of now.pictures.entries()) {
    const old = await read(was.pictures[i]!.artifact);
    const [a, b] = [decode(old), decode(p.png)];
    if (a && b) {
      const found = differ(a, b);
      if (found) reasons.push(`picture ${i + 1} differs in its pixels from ${p.top + found.top} px down`);
    } else if (!old.equals(p.png)) reasons.push(`picture ${i + 1} differs`);
  }
  return reasons;
}
