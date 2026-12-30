// Full-page pictures of every page a site project lists, taken from the run's copy of the site. Pure: the sandbox runs
// the browser, and this reads the page list and what the browser said.
import { git } from "./git.ts";
import { checkPng } from "./png.ts";
import { pageProblems, PAGE_LIST, type Page } from "./preflight.ts";
import { redact } from "./rules.ts";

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
