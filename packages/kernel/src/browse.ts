// The browser step: the old version of a project's app and the new one are each started, one at a time, and the pages
// the plan named are photographed in a browser of its own. What this file decides is which case a run is in and which
// pictures follow from it; starting an app and driving a browser belong to the executor (Workspace.browse).
import type { Artifacts } from "./artifacts.ts";
import type { AgentPicture } from "./backends.ts";
import { durationMs } from "./canonical.ts";
import type { Workspace } from "./executor.ts";
import { git } from "./git.ts";
import type { CheckFile, CheckResult, Measured } from "./checks.ts";
import { newlyMeasured } from "./checks.ts";
import { judge, UNNAMED } from "./gates.ts";
import type { TestReport } from "./junit.ts";
import { checkPng, crop, cropRows, decode, differ, encode } from "./png.ts";
import { matchesPaths, redact } from "./rules.ts";
import type { BrowserSettings, Json, Ticket } from "./types.ts";

export const MAX_PAGES = 4;
export const VIEWS = { desktop: 1280, phone: 390 } as const;
export type View = keyof typeof VIEWS;

export interface BrowsePage { name: string; address: string; signIn: boolean }

export interface BrowseRequest {
  settings: BrowserSettings;
  pages: BrowsePage[];
  /** The test account's values, read from the project's own file; null when no page needs one. */
  signIn: { at: string; fields: { selector: string; value: string }[]; submit: string } | null;
  /** Take the pictures (default) and measure each page for overlapping text and sideways scroll. False: only the tests or the checks run. */
  pictures?: boolean;
  /** The project's tests, run in the app's container once the app is up: `run` and where its JUnit report is written. */
  tests?: { run: string; report: string };
  /** Ticket checks, run in the browser container against the app. Only the named ones when `only` is given. */
  checks?: { files: CheckFile[]; only?: string[] };
  signal?: AbortSignal;
}

/** What a page measured of itself: text that sits over other text, and whether it scrolls sideways. */
export interface Measure { sideways: boolean; overlaps: string[] }

/** What the project's test command did. */
export interface TestRun {
  exitCode: number;
  output: string;
  report: TestReport | null;
  /** Why the browser the tests ran in could not be relied on, when it could not: nothing that failed in this run says anything of the change. */
  lost?: string;
}

export interface Shot {
  page: string;
  view: View;
  png: Buffer;
  /** Hosts other than the app that the page asked for and could not reach. */
  failedHosts: string[];
  /** The page showed one of the project's offline texts. */
  offline: boolean;
  measure?: Measure;
  /** The page's accessibility text, with its links. */
  text?: string;
}

export interface Browsed {
  started: boolean;
  /** Why it did not start, or the last words of the app's own log. */
  reason: string;
  shots: Shot[];
  /** What the browser run noticed and went on from, such as a page that did not load. */
  notes: string[];
  tests?: TestRun;
  checks?: CheckResult[];
}

export interface Ref { artifact: string; width: number; height: number; bytes: number }

export interface Picture {
  page: string;
  view: View;
  /** `changed`: the old and new picture, cropped to the first difference. `same`: no visible difference. `after-only`: the old version could not be shown. */
  state: "changed" | "same" | "after-only";
  before?: Ref;
  after?: Ref;
  caption: string;
}

export type Outcome = "not-set" | "no-visible-change" | "no-page" | "verified" | "not-verified" | "new-failed" | "base-failed";

/** What the step hands on: all of it names, counts and artifact ids, never a picture's bytes. */
export interface BrowserOutput {
  outcome: Outcome;
  /** The commit this was looked at on: a later look at the same commit is this one again. */
  head?: string;
  /** The one line a person is told when there are no pictures to show, or what to say beside them. */
  line: string;
  /** Only the new version did not start: the fixer's to repair. */
  broken: boolean;
  pages: BrowsePage[];
  pictures: Picture[];
  reason: string;
  notes: string[];
  /** What the new version shows that the old one did not: newly overlapping text, sideways scroll. */
  measured?: Measured[];
  /** The project's tests: what failed that the old version passed, and what was left out as old or unsteady. */
  tests?: TestsOutcome;
  /** Each page's accessibility text on both versions: what the checker and the second look read, as data. */
  text?: PageText[];
}

export interface PageText { page: string; before?: string; after?: string }
export const MAX_PAGE_TEXT = 6000;

/** Text a page or a check gave, capped and with likely secrets replaced. */
export const pageText = (text: string): string => redact(text.length > MAX_PAGE_TEXT ? `${text.slice(0, MAX_PAGE_TEXT)}\n[cut]` : text);

export interface TestsOutcome {
  ran: boolean;
  failing: { test: string; message: string }[];
  preexisting: string[];
  unstable: string[];
  /** What could not be judged, because the browser was lost rather than the test failed. */
  lost?: string[];
  /** The old version's tests could not be read, so a failure could not be told from an old one. */
  uncompared: boolean;
  counts: { passed: number; failed: number; skipped: number };
}

const ADDRESS = /^\/(?!\/)[\w\-.~!$&'()*+,;=:@%/?#[\]]{0,299}$/;

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

function pagesFrom(value: unknown): BrowsePage[] {
  if (!Array.isArray(value)) return [];
  const out: BrowsePage[] = [];
  for (const raw of value) {
    const page = raw as { address?: unknown; name?: unknown; signIn?: unknown };
    // A path below the app's own origin: never a full address, so a page can only be one the app itself serves.
    if (typeof page?.address !== "string" || !ADDRESS.test(page.address)) continue;
    const base = typeof page.name === "string" && slug(page.name) ? slug(page.name) : slug(page.address) || "home";
    let name = base;
    for (let n = 2; out.some((p) => p.name === name); n++) name = `${base}-${n}`;
    out.push({ name, address: page.address, signIn: page.signIn === true });
    if (out.length === MAX_PAGES) break;
  }
  return out;
}

/** The plan's pages, unless the implementer corrected them. The plan's acceptance points are never changed here. */
export function pagesOf(plan: unknown, implement: unknown, earlier?: unknown): BrowsePage[] {
  const corrected = pagesFrom((implement as { pages?: unknown } | null)?.pages);
  if (corrected.length) return corrected;
  const planned = pagesFrom((plan as { pages?: unknown } | null)?.pages);
  return planned.length ? planned : pagesFrom(earlier);
}

/** What the approval question says of the plan's acceptance points and pages; empty when the project has no browser step. */
export function browsingText(project: { browser?: unknown }, plan: unknown): string {
  if (!project.browser) return "";
  const points = ((plan as { points?: unknown } | null)?.points as unknown[] | undefined)?.filter((p): p is string => typeof p === "string" && p.trim() !== "") ?? [];
  const pages = pagesOf(plan, null);
  return [
    `Acceptance points: ${points.length ? points.join("; ") : "none"}`,
    `Pages to look at in a browser: ${pages.length ? pages.map((p) => `${p.address} (${p.name}${p.signIn ? ", signed in" : ""})`).join("; ") : "none"}`,
    "",
  ].join("\n");
}

/** The Playwright version a lockfile of the project holds, or null. */
export async function lockedPlaywright(repository: string, commit: string): Promise<string | null> {
  let text: string;
  try {
    text = await git(repository, "show", `${commit}:package-lock.json`);
  } catch {
    return null;
  }
  try {
    const lock = JSON.parse(text) as { packages?: { [path: string]: { version?: string } } };
    return lock.packages?.["node_modules/@playwright/test"]?.version ?? lock.packages?.["node_modules/playwright"]?.version ?? null;
  } catch {
    return null;
  }
}

/** KEY=value lines, as .env files write them. */
export function parseEnvFile(text: string): { [name: string]: string } {
  const out: { [name: string]: string } = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]!] = m[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

export interface BrowserRun {
  runId: string;
  settings: BrowserSettings;
  ticket: Ticket;
  plan: unknown;
  implement: unknown;
  /** The commit the pictures of the old version come from. */
  baseCommit: string;
  head: string;
  /** A git repository on this computer that holds both commits. */
  repository: string;
  workspace: Workspace;
  /** A workspace of its own on a commit, with the project's setup run: the old version. */
  makeBase(commit: string): Promise<Workspace>;
  /** The step's last result in this run, when there is one: the same commit is not looked at twice. */
  earlier?: BrowserOutput | null;
  artifacts: Artifacts;
  signal: AbortSignal;
  /** How long the step may spend in all, before it ends as not verified; below the step's own limit, so that a run is never lost to it. */
  budgetMs?: number;
}

/** The step's own limit is 25 minutes (see the browser workflows); the rest is for the engine to stop and reset the tree. */
export const BROWSER_BUDGET_MS = 20 * 60_000;

/** The end of a reason, with its opening words kept: they say how the app ended, such as its exit code or that it never answered. */
const tail = (text: string, length = 1500) => (text.length > length ? `${text.slice(0, 120)} [...] ${text.slice(-(length - 120))}` : text);

/** The work's answer, or the signal's reason when that comes first; an answer that arrives later is given to `late`, so that nothing it made is left. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal, late: (value: T) => void = () => {}): Promise<T> {
  if (signal.aborted) {
    work.then(late, () => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      work.then(late, () => {});
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

const result = (output: Partial<BrowserOutput> & Pick<BrowserOutput, "outcome" | "line">): BrowserOutput => ({
  broken: false, pages: [], pictures: [], reason: "", notes: [], ...output,
});

async function store(run: BrowserRun, png: Buffer): Promise<Ref | null> {
  const checked = checkPng(png);
  if (!checked.ok) return null;
  return { artifact: await run.artifacts.writeBytes(run.runId, png), width: checked.width!, height: checked.height!, bytes: png.length };
}

function left(notes: string[], page: BrowsePage, view: View, why: string): null {
  notes.push(`${page.name} ${view}: ${why}, so it is left out`);
  return null;
}

/** The pair of one view, cropped to the first difference, or the new picture alone. */
async function pictureOf(run: BrowserRun, page: BrowsePage, view: View, before: Shot | undefined, after: Shot, notes: string[]): Promise<Picture | null> {
  const offline = after.offline || after.failedHosts.length > 0 || Boolean(before?.offline);
  const caption = offline ? `An outside service was not reachable, so ${page.address} shows its offline state.` : "";
  const newer = decode(after.png);
  if (!before) {
    const cut = newer ? encode(crop(newer, 0, Math.min(newer.height, 900))) : after.png;
    const ref = await store(run, cut);
    if (!ref) return left(notes, page, view, "the picture was not a PNG within the size cap");
    return { page: page.name, view, state: "after-only", after: ref, caption };
  }
  const older = decode(before.png);
  if (!older || !newer) {
    // A PNG of a kind that is not read: shown as it is, and told apart by its bytes alone.
    if (before.png.equals(after.png)) return { page: page.name, view, state: "same", caption: "No visible difference" };
    const [a, b] = [await store(run, before.png), await store(run, after.png)];
    if (!a || !b) return left(notes, page, view, "a picture was not a PNG within the size cap");
    return { page: page.name, view, state: "changed", before: a, after: b, caption };
  }
  const where = differ(older, newer);
  if (!where) return { page: page.name, view, state: "same", caption: "No visible difference" };
  const rows = cropRows(where, Math.max(older.height, newer.height));
  const [a, b] = [await store(run, encode(crop(older, rows.top, rows.height))), await store(run, encode(crop(newer, rows.top, rows.height)))];
  if (!a || !b) return left(notes, page, view, "a picture was not a PNG within the size cap");
  return { page: page.name, view, state: "changed", before: a, after: b, caption };
}

export async function credentials(run: Pick<BrowserRun, "settings" | "workspace" | "signal">, pages: BrowsePage[], notes: string[]): Promise<BrowseRequest["signIn"]> {
  const need = pages.some((p) => p.signIn);
  const sign = run.settings.signIn;
  if (!need || !sign) return null;
  const file = sign.file ? await run.workspace.run(`cat -- '${sign.file.replaceAll("'", "'\\''")}'`, run.signal) : { exitCode: 0, output: "" };
  const known = file.exitCode === 0 ? parseEnvFile(file.output) : {};
  const fields = sign.fields.map((f) => ({ selector: f.selector, value: f.value ?? (f.env ? known[f.env] : undefined) }));
  if (fields.some((f) => f.value === undefined)) {
    notes.push("the test sign-in could not be read from the project, so the pages that need it are left out");
    return null;
  }
  return { at: sign.at, fields: fields as { selector: string; value: string }[], submit: sign.submit };
}

export async function runBrowser(run: BrowserRun): Promise<{ status: "succeeded" | "failed"; output: BrowserOutput }> {
  const done = (output: BrowserOutput) => ({ status: (output.broken ? "failed" : "succeeded") as "succeeded" | "failed", output: { ...output, head: run.head } });
  const { settings } = run;
  if (run.earlier && !run.earlier.broken && run.earlier.head === run.head) return done(run.earlier);
  const outer = run.signal;
  const signal = AbortSignal.any([outer, AbortSignal.timeout(run.budgetMs ?? BROWSER_BUDGET_MS)]);
  const notes: string[] = [];
  try {
    const changed = (await git(run.repository, "diff", "--name-only", "-z", run.baseCommit, run.head, "--")).split("\0").filter(Boolean);
    if (!changed.some((path) => matchesPaths(settings.visible, path))) {
      return done(result({ outcome: "no-visible-change", line: "No visible change: no file that shows on a page was changed." }));
    }
    const pages = pagesOf(run.plan, run.implement, run.ticket.revise?.pages);
    if (!pages.length) {
      return done(result({ outcome: "no-page", line: "Visible files changed, but the plan named no page to look at, so there are no pictures." }));
    }
    if (!run.workspace.browse) {
      return done(result({ outcome: "not-verified", pages, line: "Not verified in a browser: this run has no browser.", reason: "the executor has no browser" }));
    }
    for (const commit of settings.conveyorPlaywright || settings.foundryPlaywright ? [] : [run.baseCommit, run.head]) {
      const locked = await lockedPlaywright(run.repository, commit);
      if (locked !== settings.playwright) {
        const reason = `the project locks Playwright ${locked ?? "nowhere"} and the browser is ${settings.playwright}`;
        return done(result({ outcome: "not-verified", pages, line: `Not verified in a browser: ${reason}.`, reason }));
      }
    }
    const signIn = await credentials(run, pages, notes);
    const shown = pages.filter((p) => !p.signIn || signIn);
    if (!shown.length) return done(result({ outcome: "not-verified", pages, notes, line: "Not verified in a browser: no page could be reached without a test sign-in." }));
    const request: BrowseRequest = { settings, pages: shown, signIn, signal, ...(settings.tests && { tests: { run: settings.tests.run, report: settings.tests.report.path } }) };

    // One app at a time: the old version, then the new one. Only an app that cannot be made or does not come up counts as
    // not started; a fault of the browser itself is not the change's, so it ends the step as not verified.
    let before: Browsed;
    let base: Workspace | undefined;
    try {
      try {
        base = await abortable(run.makeBase(run.baseCommit), signal, (late) => void late.dispose().catch(() => {}));
      } catch (error) {
        signal.throwIfAborted();
        base = undefined;
        before = { started: false, reason: (error as Error).message, shots: [], notes: [] };
      }
      before ??= await base!.browse!(request, signal);
    } finally {
      await base?.dispose().catch(() => {});
    }
    outer.throwIfAborted();
    const after = await run.workspace.browse(request, signal);
    outer.throwIfAborted();
    notes.push(...before.notes, ...after.notes);
    const tests = after.started && settings.tests ? await judgeTests(run, request, before, after, signal, notes) : undefined;
    const measured = before.started ? newlyMeasured(before.shots, after.shots) : [];

    if (!before.started && !after.started) {
      return done(result({
        outcome: "not-verified", pages, notes,
        line: "Not verified in a browser: neither the old nor the new version started.",
        reason: `old: ${tail(before.reason)}\nnew: ${tail(after.reason)}`,
      }));
    }
    if (before.started && !after.started) {
      return done(result({
        outcome: "new-failed", broken: true, pages, notes, reason: tail(after.reason),
        line: "The new version did not start, though the old one did.",
      }));
    }
    const pictures: Picture[] = [];
    for (const page of shown) {
      for (const view of Object.keys(VIEWS) as View[]) {
        const now = after.shots.find((s) => s.page === page.name && s.view === view);
        if (!now) {
          notes.push(`${page.name} ${view}: the new version gave no picture`);
          continue;
        }
        const picture = await pictureOf(run, page, view, before.started ? before.shots.find((s) => s.page === page.name && s.view === view) : undefined, now, notes);
        if (picture) pictures.push(picture);
      }
    }
    if (!pictures.length) {
      return done(result({ outcome: "not-verified", pages: shown, notes, line: "Not verified in a browser: no page gave a picture.", reason: tail(after.reason) }));
    }
    const text = shown.flatMap((page): PageText[] => {
      const of = (side: Browsed) => side.shots.find((s) => s.page === page.name && s.text)?.text;
      const [was, now] = [of(before), of(after)];
      return was || now ? [{ page: page.name, ...(was && { before: pageText(was) }), ...(now && { after: pageText(now) }) }] : [];
    });
    // A new test failure goes to the fixer as a version that does not start does; the pictures stay for the person.
    const extra = { tests, measured, ...(text.length && { text }), ...(tests?.failing.length && { broken: true, reason: `tests failed that passed before: ${tests.failing.map((f) => f.test).join(", ")}` }) };
    if (!before.started) {
      return done(result({
        outcome: "base-failed", pages: shown, pictures, notes, ...extra, reason: extra.reason ?? tail(before.reason),
        line: "The old version did not start, so only the new pictures are shown.",
      }));
    }
    return done(result({
      outcome: "verified", pages: shown, pictures, notes, ...extra,
      line: pictures.every((p) => p.state === "same") ? "No visible difference." : "",
    }));
  } catch (error) {
    outer.throwIfAborted();
    // A missing picture never blocks a delivery.
    const why = signal.aborted ? "the step ran out of its time" : (error as Error).message.split("\n")[0]!;
    return done(result({ outcome: "not-verified", notes, reason: why, line: `Not verified in a browser: ${why}` }));
  }
}

/**
 * A test that never had a browser: the connection could not be made, or the browser had gone before the test had a page to
 * open. A closed page later in a test is not this: the change may have closed it, and the rerun tells.
 */
export const NO_BROWSER = /\bbrowserType\.(?:connect|launch)\b|\bbrowser(?:\.newContext|Context\.newPage): .*\bclosed\b/;

/** At most this many runs of the new version's tests: two to confirm a failure, and one more for a run that lost its browser. */
const MAX_LOOKS = 3;

/**
 * The project's tests as an ordinary gate: the new version's failures are read against the old version's, then run again on
 * a fresh app, so that only what fails twice and passed before is charged to the change. Nothing is charged when the
 * old version's tests could not be read: a failure cannot then be told from an old one. A failure that came of losing the
 * browser says nothing of the change, on either version: it is never charged, and what stays untold is named as lost.
 */
async function judgeTests(run: BrowserRun, request: BrowseRequest, before: Browsed, after: Browsed, signal: AbortSignal, notes: string[]): Promise<TestsOutcome> {
  const tally = (report: TestReport | null) => {
    const values = Object.values(report?.tests ?? {});
    return { passed: values.filter((v) => v === "passed").length, failed: values.filter((v) => v === "failed").length, skipped: values.filter((v) => v === "skipped").length };
  };
  const now = after.tests;
  const empty = (uncompared: boolean): TestsOutcome => ({ ran: Boolean(now), failing: [], preexisting: [], unstable: [], uncompared, counts: tally(now?.report ?? null) });
  if (!now) return empty(false);
  const was = before.started ? before.tests : undefined;
  const baseline = was ? { failed: was.exitCode !== 0, ...(was.report && { tests: was.report.tests }) } : null;
  const noBrowser = (tests: TestRun, id: string) => Boolean(tests.lost) || NO_BROWSER.test(tests.report?.messages[id] ?? "");

  /** One run of the new version's tests, as far as it can be believed. */
  const look = (tests: TestRun) => {
    if (tests.lost) notes.push(`the tests' browser was lost on the new version: ${tests.lost}`);
    const { charged, preexisting } = judge(tests, baseline);
    if (tests.lost && !tests.report) return { tests, failed: [], lost: [UNNAMED], preexisting };
    return { tests, failed: charged.filter((id) => !noBrowser(tests, id)), lost: charged.filter((id) => noBrowser(tests, id)), preexisting };
  };
  type Look = ReturnType<typeof look>;
  const says = ({ tests, failed, lost }: Look, id: string) => {
    if (failed.includes(id)) return "failed";
    return lost.includes(id) || (tests.lost && tests.report?.tests[id] !== "passed") ? "nothing" : "passed";
  };

  if (was?.lost) notes.push(`the tests' browser was lost on the old version: ${was.lost}`);
  const looks = [look(now)];
  // Failing now, and on the old version only for want of a browser: whether it failed before is not known.
  const untold = looks[0]!.preexisting.filter((id) => noBrowser(was!, id));
  const preexisting = looks[0]!.preexisting.filter((id) => !untold.includes(id));
  const suspects = () => [...new Set(looks.flatMap((l) => [...l.failed, ...l.lost]))];
  const count = (id: string, word: string) => looks.filter((l) => says(l, id) === word).length;
  const open = (id: string) => !count(id, "passed") && count(id, "failed") < 2;
  if (suspects().length && !baseline) {
    notes.push("the old version's tests were not read, so a failing test could not be told from an old one");
    return empty(true);
  }
  // The same code once more, on an app started fresh with its fake data as it was.
  while (looks.length < MAX_LOOKS && suspects().some(open)) {
    const again = (await run.workspace.browse!({ ...request, pictures: false }, signal)).tests;
    looks.push(again ? look(again) : looks.at(-1)!);
  }
  const failing = suspects().filter((id) => !count(id, "passed") && count(id, "failed") >= 2);
  const lost = [...suspects().filter(open), ...untold];
  const best = looks.find((l) => !l.lost.length) ?? looks[0]!;
  return {
    ran: true, uncompared: false, counts: tally(best.tests.report), preexisting,
    failing: failing.map((test) => ({ test, message: looks.findLast((l) => l.failed.includes(test))!.tests.report?.messages[test] ?? "" })),
    unstable: suspects().filter((id) => count(id, "failed") && count(id, "passed")),
    ...(lost.length && { lost }),
  };
}

export const browserTimeoutMs = (settings: BrowserSettings): number => durationMs(settings.startTimeout ?? "4m") ?? 240_000;

/** The most a model takes in one picture: pixels a side, and bytes before they are encoded. */
export const SHOWN_LIMIT = { side: 8000, bytes: 3_500_000 };

/** The pictures a browser step's result names, read back for an agent to look at, in the order they are listed. */
export async function picturesFor(artifacts: Artifacts, runId: string, output: unknown): Promise<AgentPicture[]> {
  const out: AgentPicture[] = [];
  for (const picture of (output as Partial<BrowserOutput> | null)?.pictures ?? []) {
    for (const side of ["before", "after"] as const) {
      const ref = picture[side];
      if (!ref) continue;
      const name = `${picture.page}, ${picture.view} (${VIEWS[picture.view]} px wide), ${side} the change`;
      const fits = ref.width <= SHOWN_LIMIT.side && ref.height <= SHOWN_LIMIT.side && ref.bytes <= SHOWN_LIMIT.bytes;
      // A missing picture never blocks.
      const png = fits ? await artifacts.readBytes(runId, ref.artifact).catch(() => undefined) : undefined;
      const label = png ? `Picture: ${name}.` : `Not attached: ${name}, ${fits ? "which could not be read" : "which is too large"}.`;
      out.push({ label, artifact: ref.artifact, ...(png && { png }) });
    }
  }
  return out;
}

/** The result as the journal keeps it. */
export const asOutput = (output: BrowserOutput): Json => output as unknown as Json;
