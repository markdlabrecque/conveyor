// Ticket checks: Playwright checks a checker agent writes from the ticket and its approved points, and what the engine
// makes of their results on the old and the new version. The agent never runs them and no other agent can change them:
// they live in the journal and in an artifact, never in the working copy, and reach the browser container on its stdin.
import type { Artifacts } from "./artifacts.ts";
import type { Shot } from "./browse.ts";
import type { TestStatus } from "./junit.ts";

export const MAX_CHECKS = 8;
export const MAX_CHECK_BYTES = 20_000;
/** Fix rounds a failing check or a named visual fault gets before a person decides. */
export const CHECK_ROUNDS = 2;

/** `point` is the number of the approved point the check tests, from 1; `already` is the checker's word that it held before. */
export interface CheckFile { name: string; source: string; point?: number; already?: boolean }
export interface CheckResult {
  name: string;
  status: TestStatus;
  message: string;
  /** Set when the check did not run, which says nothing of the page: `compile` is the check's own fault, the rest the run's. */
  notRun?: "compile" | "sign-in" | "lost" | "stopped";
  /** The page's accessibility text where the check failed. */
  page?: string;
}

/** What the checker hands on: checks to run, and visual faults it names from the pictures and the measured list. */
export interface CheckerOutput { checks: CheckFile[]; faults: string[]; notes: string[] }

const NAME = /^[a-z0-9][a-z0-9-]*$/;
/** Longer names are cut to this: a name is only a label, so its length never costs a check. */
const MAX_NAME = 40;
/** Only Playwright's own test module may be imported; a check has no other way to reach a file or a process. */
const FORBIDDEN = /\brequire\s*\(|\bimport\s*\(|\bprocess\b|\bchild_process\b|\bnode:|\beval\s*\(|\bFunction\s*\(/;

/** The name, or one cut to fit that no other check has. */
function fit(name: string, taken: Set<string>): string {
  if (name.length <= MAX_NAME) return name;
  for (let n = 1; ; n++) {
    const end = n === 1 ? "" : `-${n}`;
    const short = name.slice(0, MAX_NAME - end.length).replace(/-+$/, "") + end;
    if (!taken.has(short)) return short;
  }
}

/** The checks that are fit to run, and why the others are not. A check is code written by a model: nothing else about it is trusted. */
export function acceptChecks(value: unknown, points = 0): { checks: CheckFile[]; rejected: string[] } {
  const checks: CheckFile[] = [];
  const rejected: string[] = [];
  const list = Array.isArray((value as { checks?: unknown } | null)?.checks) ? ((value as { checks: unknown[] }).checks) : [];
  const given = list.map((raw) => String((raw as { name?: unknown } | null)?.name ?? ""));
  for (const raw of list) {
    const item = raw as { name?: unknown; source?: unknown; point?: unknown; already?: unknown };
    const name = fit(typeof item?.name === "string" ? item.name : "", new Set([...given, ...checks.map((c) => c.name)]));
    const source = typeof item?.source === "string" ? item.source : "";
    if (!NAME.test(name)) rejected.push(`a check named "${name.slice(0, 40)}" has no usable name`);
    else if (checks.some((c) => c.name === name)) rejected.push(`${name}: the name is used twice`);
    else if (!source.trim() || source.length > MAX_CHECK_BYTES) rejected.push(`${name}: empty or over ${MAX_CHECK_BYTES} characters`);
    else if (FORBIDDEN.test(source)) rejected.push(`${name}: it reaches for something a check may not use`);
    else if ([...source.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm)].some((m) => m[1] !== "@playwright/test")) rejected.push(`${name}: it imports something other than @playwright/test`);
    else if (!/\btest\s*\(/.test(source)) rejected.push(`${name}: it holds no test`);
    else if (points && !(Number.isInteger(item.point) && (item.point as number) >= 1 && (item.point as number) <= points)) rejected.push(`${name}: it names no approved point`);
    else if (checks.length < MAX_CHECKS) checks.push({ name, source, ...(points > 0 && { point: item.point as number, already: item.already === true }) });
    else rejected.push(`${name}: more than ${MAX_CHECKS} checks`);
  }
  return { checks, rejected };
}

/** Kept in the run's artifacts as one text, outside the working copy. */
export async function keepChecks(artifacts: Artifacts, runId: string, checks: CheckFile[]): Promise<string> {
  return artifacts.write(runId, checks.map((c) => `// ${c.name}\n${c.source}`).join("\n\n"));
}

export type Standing = "proof" | "already-true" | "failed" | "unstable" | "unchecked";

export interface CheckLine {
  name: string;
  standing: Standing;
  /** What the check said, or why it could not be checked. */
  message: string;
  point?: number;
  /** The second look's sentence. */
  why?: string;
  /** It had its second look: it gets no other. */
  looked?: boolean;
  /** It has passed on a new version: a later failure is real. */
  passed?: boolean;
  /** The artifact that holds the corrected check, used from then on in place of the original. */
  corrected?: string;
}

/**
 * One check, from what it did on the old version, on the new one, and on the new one again on a fresh app.
 * A check that passes on the old version proves nothing about the change. A failure that does not come back is unstable
 * and blocks nothing. A check that did not run is not counted at all.
 */
export function stand(before: CheckResult | undefined, after: CheckResult | undefined, again: CheckResult | undefined): CheckLine | null {
  if (!after || after.status === "skipped") return null;
  const name = after.name;
  // A run that was lost is no verdict on either side of a failure.
  const lost = [after, again].find((r) => r?.notRun && r.notRun !== "compile");
  if (lost) return { name, standing: "unchecked", message: notRunText(lost) };
  if (after.status === "failed") {
    if (again && again.status !== "failed") return { name, standing: "unstable", message: after.message };
    return { name, standing: "failed", message: again?.message || after.message };
  }
  return { name, standing: before?.status === "passed" ? "already-true" : "proof", message: "" };
}

const NOT_RUN = {
  compile: "The check could not be read as a test.",
  "sign-in": "The test sign-in did not work.",
  lost: "The browser was lost while it ran.",
  stopped: "The checks were stopped before it ran.",
};
export const notRunText = (result: CheckResult): string => NOT_RUN[result.notRun!];

export type Verdict = "not-met" | "could-not-check" | "met" | "already-true";

/** One approved point, or one check when the plan approved no points. */
export interface PointLine { text: string; verdict: Verdict; reason: string }

const VERDICT: { [standing in Standing]: Verdict } = { failed: "not-met", unchecked: "could-not-check", unstable: "could-not-check", proof: "met", "already-true": "already-true" };
const WORST: Verdict[] = ["not-met", "could-not-check", "met", "already-true"];

const firstLine = (text: string) => text.split("\n").find((l) => l.trim())?.slice(0, 300) ?? "";

/** The results by approved point, the worst of a point's checks counting; a point no check tests was not checked. */
export function byPoint(points: string[], results: CheckLine[], none: string): PointLine[] {
  const line = (text: string, checks: CheckLine[]): PointLine => {
    const worst = [...checks].sort((a, b) => WORST.indexOf(VERDICT[a.standing]) - WORST.indexOf(VERDICT[b.standing]))[0];
    if (!worst) return { text, verdict: "could-not-check", reason: none };
    const verdict = VERDICT[worst.standing];
    const reason = verdict === "met" || verdict === "already-true" ? ""
      : worst.standing === "unstable" ? "Its check failed once and then passed." : worst.why || firstLine(worst.message);
    return { text, verdict, reason };
  };
  return points.length ? points.map((text, i) => line(text, results.filter((r) => r.point === i + 1))) : results.map((r) => line(r.name, [r]));
}

/** Such as "4 of 4 met (3 by this change, 1 already true before)". */
export function countLine(points: PointLine[]): string {
  const count = (verdict: Verdict) => points.filter((p) => p.verdict === verdict).length;
  const [met, already] = [count("met"), count("already-true")];
  const parts = [met ? `${met} by this change` : "", already ? `${already} already true before` : ""].filter(Boolean).join(", ");
  const rest = [count("not-met") ? `${count("not-met")} not met` : "", count("could-not-check") ? `${count("could-not-check")} could not check` : ""].filter(Boolean).join(", ");
  return `${met + already} of ${points.length} met${parts ? ` (${parts})` : ""}${rest ? `; ${rest}` : ""}`;
}

export interface Measured { page: string; view: string; kind: "overlap" | "sideways"; detail: string }
export const MAX_MEASURED = 20;

/** Text that newly overlaps other text, and pages that newly scroll sideways: what the new version measures that the old one did not. */
export function newlyMeasured(before: Shot[], after: Shot[]): Measured[] {
  const out: Measured[] = [];
  for (const now of after) {
    if (!now.measure) continue;
    const was = before.find((s) => s.page === now.page && s.view === now.view)?.measure;
    if (!was) continue;
    if (now.measure.sideways && !was.sideways) out.push({ page: now.page, view: now.view, kind: "sideways", detail: "the page scrolls sideways" });
    for (const overlap of now.measure.overlaps) if (!was.overlaps.includes(overlap)) out.push({ page: now.page, view: now.view, kind: "overlap", detail: overlap });
  }
  return out.slice(0, MAX_MEASURED);
}
