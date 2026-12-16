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

export interface CheckFile { name: string; source: string }
export interface CheckResult { name: string; status: TestStatus; message: string }

/** What the checker hands on: checks to run, and visual faults it names from the pictures and the measured list. */
export interface CheckerOutput { checks: CheckFile[]; faults: string[]; notes: string[] }

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Only Playwright's own test module may be imported; a check has no other way to reach a file or a process. */
const FORBIDDEN = /\brequire\s*\(|\bimport\s*\(|\bprocess\b|\bchild_process\b|\bnode:|\beval\s*\(|\bFunction\s*\(/;

/** The checks that are fit to run, and why the others are not. A check is code written by a model: nothing else about it is trusted. */
export function acceptChecks(value: unknown): { checks: CheckFile[]; rejected: string[] } {
  const checks: CheckFile[] = [];
  const rejected: string[] = [];
  const list = Array.isArray((value as { checks?: unknown } | null)?.checks) ? ((value as { checks: unknown[] }).checks) : [];
  for (const raw of list) {
    const item = raw as { name?: unknown; source?: unknown };
    const name = typeof item?.name === "string" ? item.name : "";
    const source = typeof item?.source === "string" ? item.source : "";
    if (!NAME.test(name)) rejected.push(`a check named "${name.slice(0, 40)}" has no usable name`);
    else if (checks.some((c) => c.name === name)) rejected.push(`${name}: the name is used twice`);
    else if (!source.trim() || source.length > MAX_CHECK_BYTES) rejected.push(`${name}: empty or over ${MAX_CHECK_BYTES} characters`);
    else if (FORBIDDEN.test(source)) rejected.push(`${name}: it reaches for something a check may not use`);
    else if ([...source.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm)].some((m) => m[1] !== "@playwright/test")) rejected.push(`${name}: it imports something other than @playwright/test`);
    else if (!/\btest\s*\(/.test(source)) rejected.push(`${name}: it holds no test`);
    else if (checks.length < MAX_CHECKS) checks.push({ name, source });
    else rejected.push(`${name}: more than ${MAX_CHECKS} checks`);
  }
  return { checks, rejected };
}

/** Kept in the run's artifacts as one text, outside the working copy. */
export async function keepChecks(artifacts: Artifacts, runId: string, checks: CheckFile[]): Promise<string> {
  return artifacts.write(runId, checks.map((c) => `// ${c.name}\n${c.source}`).join("\n\n"));
}

export type Standing = "proof" | "already-true" | "failed" | "unstable";

export interface CheckLine { name: string; standing: Standing; message: string }

/**
 * One check, from what it did on the old version, on the new one, and on the new one again on a fresh app.
 * A check that passes on the old version proves nothing about the change. A failure that does not come back is unstable
 * and blocks nothing. A check that did not run is not counted at all.
 */
export function stand(before: CheckResult | undefined, after: CheckResult | undefined, again: CheckResult | undefined): CheckLine | null {
  if (!after || after.status === "skipped") return null;
  const name = after.name;
  if (after.status === "failed") {
    if (again && again.status !== "failed") return { name, standing: "unstable", message: after.message };
    return { name, standing: "failed", message: again?.message || after.message };
  }
  return { name, standing: before?.status === "passed" ? "already-true" : "proof", message: "" };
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
