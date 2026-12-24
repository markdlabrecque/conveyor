// The ticket-checks step: the checks the checker agent wrote run in the browser container on the old version and on the
// new one, each on an app of its own. A check that fails twice, or that does not run as a test, gets a second look by an
// agent of its own, which says whether the page or the check is wrong. What one check says is judged by `stand`
// (checks.ts); this file orders the runs.
import { abortable, BROWSER_BUDGET_MS, credentials, NO_BROWSER, pageText, type BrowseRequest, type BrowserRun, type Browsed } from "./browse.ts";
import {
  acceptChecks, byPoint, CHECK_ROUNDS, countLine, notRunText, stand, type CheckFile, type CheckLine, type CheckResult, type PointLine,
} from "./checks.ts";
import { classify } from "./errors.ts";
import type { Workspace } from "./executor.ts";
import { redact } from "./rules.ts";
import { mismatch } from "./schema.ts";
import type { Json, Schema, Usage } from "./types.ts";

export interface ChecksOutput {
  outcome: "none" | "ran" | "not-verified";
  head?: string;
  /** What a person is told in one line. */
  line: string;
  /** A check is confirmed failing, or the checker named a visual fault: the fixer's to repair. */
  broken: boolean;
  /** The second look was taken in this step: the judge was called once, over every check that failed. */
  secondLook?: boolean;
  /** Still broken, and the last fix changed no file. */
  stuck?: boolean;
  results: CheckLine[];
  /** What `points` lists: the plan's approved points, or the checks by name where it approved none. */
  of: "points" | "checks";
  /** The results by approved point, or by check where the plan approved none. */
  points: PointLine[];
  /** Visual faults the checker named from the pictures; the fixer sees them once, in the first round. */
  faults: string[];
  /** What the fixer is given: the confirmed failures and the visual faults, and nothing that was not confirmed. */
  reason: string;
  notes: string[];
  /** The checks as one text, kept outside the working copy. */
  artifact?: string;
  /** Checks the second look replaced, each with the artifacts that hold both texts. */
  corrections?: { name: string; why: string; original: string; corrected: string }[];
}

export const SECOND_LOOK: Schema = {
  type: "object", required: ["checks"], additionalProperties: false,
  properties: {
    checks: {
      type: "array",
      items: {
        type: "object", required: ["name", "verdict", "reason"], additionalProperties: false,
        properties: { name: { type: "string" }, verdict: { type: "string", enum: ["page-wrong", "check-wrong", "cannot-tell"] }, reason: { type: "string" }, source: { type: "string" } },
      },
    },
  },
};
/** The second look's own time and, after it, the runs of the checks it corrected. */
const LOOK_MS = 6 * 60_000;
const CORRECTED_MS = 8 * 60_000;

export interface ChecksRun extends Pick<BrowserRun, "runId" | "settings" | "ticket" | "baseCommit" | "head" | "workspace" | "makeBase" | "artifacts" | "signal" | "budgetMs"> {
  checks: CheckFile[];
  faults: string[];
  /** The plan's approved points; none, and results go by check names. */
  points?: string[];
  /** This step's last result in this run. */
  earlier?: ChecksOutput | null;
  /** The checker did not finish, so there are no checks to speak of. */
  unwritten?: boolean;
  /** Which visit of the step this is: the first round is 1, and the fixer has had `round - 1` turns. */
  round: number;
  artifact?: string;
  /** One session over every check that failed, for the page's and the check's side of it. Without it a failure is confirmed as it stands. */
  secondLook?(asked: Json, signal: AbortSignal): Promise<{ output: Json; usage?: Usage; transcript?: string }>;
}

export interface ChecksDone { status: "succeeded" | "failed"; output: ChecksOutput; usage?: Usage; transcript?: string }

const byName = (results: CheckResult[] | undefined, name: string) => results?.find((r) => r.name === name);
/** A failure that says the browser itself could not start or was closed is a run that was lost, not a verdict on the page. */
export const lostBrowser = (results: CheckResult[] | undefined) =>
  results?.map((r): CheckResult => (r.status === "failed" && !r.notRun && NO_BROWSER.test(r.message) ? { ...r, notRun: "lost" } : r));
const sentence = (text: string) => redact(text.replace(/\s+/g, " ").trim()).slice(0, 300);

export async function runChecks(run: ChecksRun): Promise<ChecksDone> {
  const points = run.points ?? [];
  let spent: { usage?: Usage; transcript?: string } = {};
  const done = (output: Omit<ChecksOutput, "of">): ChecksDone => ({
    status: output.broken ? "failed" : "succeeded", output: { ...output, of: points.length ? "points" : "checks", head: run.head, ...(run.artifact && { artifact: run.artifact }) }, ...spent,
  });
  const none = run.unwritten ? "The checker did not finish, so no check was written." : "No check was written for this point.";
  const empty = (o: Partial<ChecksOutput> & Pick<ChecksOutput, "outcome" | "line">, why = o.line): Omit<ChecksOutput, "of"> => {
    // Nothing ran: every approved point, and every check by name, was not checked.
    const unchecked = byPoint(points.length ? points : run.checks.map((c) => c.name), [], why);
    return { broken: false, results: [], points: unchecked, faults: [], reason: "", notes: [], ...o, ...(unchecked.length && { line: countLine(unchecked) }) };
  };
  const outer = run.signal;
  const signal = AbortSignal.any([outer, AbortSignal.timeout(run.budgetMs ?? BROWSER_BUDGET_MS)]);
  const notes: string[] = [];
  const open = (run.settings.unmet ?? "open") === "open";
  // The fix changed no file: what was found stands, and there is no other round.
  const earlier = run.earlier?.outcome === "ran" ? run.earlier : null;
  if (earlier && earlier.head === run.head) {
    const stuck = earlier.broken && !open && earlier.results.some((r) => r.standing === "failed");
    const { secondLook: _took, ...kept } = earlier;
    return done({ ...kept, broken: stuck, ...(stuck && { stuck }), faults: [] });
  }
  if (!run.checks.length && !run.faults.length) return done(empty({ outcome: "none", line: "No ticket checks were written." }, none));
  try {
    if (!run.workspace.browse) return done(empty({ outcome: "not-verified", line: "Ticket checks were not run: this run has no browser." }));
    const was = new Map((earlier?.results ?? []).map((r) => [r.name, r]));
    // A check the second look corrected goes on as corrected.
    const files = await Promise.all(run.checks.map(async (c) => {
      const corrected = was.get(c.name)?.corrected;
      return corrected ? { ...c, source: await run.artifacts.read(run.runId, corrected) } : c;
    }));
    const signIn = await credentials(run, [{ name: "checks", address: "/", signIn: true }], notes);
    const request: BrowseRequest = { settings: run.settings, pages: [], signIn, pictures: false, checks: { files }, signal };
    const unsigned = Boolean(run.settings.signIn) && !signIn;
    const onBase = async (asked: BrowseRequest): Promise<Browsed> => {
      let base: Workspace | undefined;
      try {
        try {
          base = await abortable(run.makeBase(run.baseCommit), asked.signal!, (late) => void late.dispose().catch(() => {}));
        } catch (error) {
          asked.signal!.throwIfAborted();
          return { started: false, reason: (error as Error).message, shots: [], notes: [] };
        }
        return await base.browse!(asked, asked.signal!);
      } finally {
        await base?.dispose().catch(() => {});
      }
    };

    const before = await onBase(request);
    outer.throwIfAborted();
    const after = await run.workspace.browse(request, signal);
    outer.throwIfAborted();
    notes.push(...before.notes, ...after.notes);
    if (!after.started) {
      const reason = after.reason.slice(-1500);
      return done(empty({ outcome: "not-verified", broken: before.started, notes, reason, line: "The new version did not start for the ticket checks." }));
    }
    const olds = before.started ? lostBrowser(before.checks) : undefined;
    const news = unsigned ? files.map((f): CheckResult => ({ name: f.name, status: "failed", message: "", notRun: "sign-in" })) : lostBrowser(after.checks);
    // A failure is run again on an app started fresh: a different answer is unstable and blocks nothing.
    const failedNow = (news ?? []).filter((r) => r.status === "failed" && !r.notRun).map((r) => r.name);
    let agains: CheckResult[] | undefined;
    if (failedNow.length) {
      const second = await run.workspace.browse({ ...request, checks: { files, only: failedNow } }, signal);
      notes.push(...second.notes);
      agains = second.started ? lostBrowser(second.checks) : failedNow.map((name) => ({ name, status: "failed" as const, message: "", notRun: "stopped" as const }));
    }
    outer.throwIfAborted();

    const results: CheckLine[] = [];
    const suspects: { file: CheckFile; line: CheckLine; old?: CheckResult; now: CheckResult }[] = [];
    for (const file of files) {
      const [old, now, again] = [byName(olds, file.name), byName(news, file.name), byName(agains, file.name)];
      const stood = stand(old, now, again);
      if (!stood) continue;
      const known = was.get(file.name);
      const line: CheckLine = {
        ...stood, message: redact(stood.message), ...(file.point && { point: file.point }),
        ...(known?.looked && { looked: true }), ...(known?.corrected && { corrected: known.corrected }),
        ...((known?.passed || stood.standing === "proof" || stood.standing === "already-true") && { passed: true }),
      };
      results.push(line);
      if (line.standing !== "failed") continue;
      const compile = now!.notRun === "compile";
      if (compile) line.message = `${notRunText(now!)} ${line.message}`.trim();
      // It passed before the last change, or the second look already blamed the page: this is a real failure.
      if (!compile && known?.passed) line.why = "It passed before the last change and fails now.";
      else if (!compile && known?.standing === "failed") line.why = known.why ?? "";
      else if (known?.looked) Object.assign(line, { standing: "unchecked", why: known.why ?? "" });
      else if (run.secondLook) suspects.push({ file, line, ...(old && { old }), now: (compile ? now : again ?? now)! });
      else if (compile) line.standing = "unchecked";
    }

    const corrections: NonNullable<ChecksOutput["corrections"]> = [...(earlier?.corrections ?? [])];
    let secondLook = false;
    if (suspects.length) {
      for (const { line } of suspects) Object.assign(line, { looked: true, standing: "unchecked" });
      spent = await look(run, points, suspects, signIn, onBase, corrections, notes);
      secondLook = true;
    }

    // Faults the checker named go to the fixer once; the fixer's round is the answer to them.
    const faults = run.round === 1 ? run.faults : [];
    const final = run.round > CHECK_ROUNDS;
    const failed = results.filter((r) => r.standing === "failed");
    const broken = (failed.length > 0 || faults.length > 0) && !(final && open);
    const found = byPoint(points, results, none);
    const told = (f: CheckLine) => `${f.name}: ${f.message}${f.point ? `\n  Approved point: ${points[f.point - 1]}` : ""}${f.why ? `\n  Second look: ${f.why}` : ""}`;
    return done({
      outcome: "ran", broken, results, points: found, faults, notes, line: found.length ? countLine(found) : "No ticket checks were counted.",
      ...(corrections.length && { corrections }), ...(secondLook && { secondLook }),
      reason: broken ? [...failed.map(told), ...faults.map((f) => `visual fault: ${f}`)].join("\n").slice(0, 3000) : "",
    });
  } catch (error) {
    outer.throwIfAborted();
    if (["limit", "unreachable"].includes(classify(error).errorClass)) throw error;
    const why = signal.aborted ? "the step ran out of its time" : (error as Error).message.split("\n")[0]!;
    return done(empty({ outcome: "not-verified", notes, reason: why, line: `Ticket checks were not run: ${why}` }));
  }
}

type Suspect = { file: CheckFile; line: CheckLine; old?: CheckResult; now: CheckResult };
type Answer = { name: string; verdict: "page-wrong" | "check-wrong" | "cannot-tell"; reason: string; source?: string };

/**
 * The second look over every suspect at once, and what becomes of its answers: a page it blames is a failure, and a check
 * it corrects counts only if the correction passes on the new version and, unless the point was already true, fails on the
 * old one. Each suspect stands as unchecked until an answer says otherwise, so that nothing that goes wrong here loses a run.
 */
async function look(
  run: ChecksRun, points: string[], suspects: Suspect[], signIn: BrowseRequest["signIn"], onBase: (request: BrowseRequest) => Promise<Browsed>,
  corrections: NonNullable<ChecksOutput["corrections"]>, notes: string[],
): Promise<{ usage?: Usage; transcript?: string }> {
  const side = (r: CheckResult | undefined) => (r
    ? { result: r.notRun === "compile" ? "did not run" : r.status, message: redact(r.message), ...(r.page && { page: pageText(r.page) }) }
    : { result: "not known" });
  const asked = suspects.map(({ file, line, old, now }) => ({
    name: file.name, ...(file.point && { point: file.point, pointText: points[file.point - 1]!, markedAlreadyTrue: file.already === true }),
    source: file.source, oldVersion: side(old), newVersion: { ...side(now), message: line.message },
  }));
  let answers: Answer[] = [];
  let spent: { usage?: Usage; transcript?: string } = {};
  const stop = AbortSignal.any([run.signal, AbortSignal.timeout(LOOK_MS)]);
  try {
    const looked = await abortable(run.secondLook!(asked as unknown as Json, stop), stop);
    spent = { ...(looked.usage && { usage: looked.usage }), ...(looked.transcript !== undefined && { transcript: looked.transcript }) };
    const problem = mismatch(SECOND_LOOK, looked.output);
    if (problem) throw new Error(`its answer does not match its schema: ${problem}`);
    answers = (looked.output as unknown as { checks: Answer[] }).checks;
  } catch (error) {
    run.signal.throwIfAborted();
    if (["limit", "unreachable"].includes(classify(error).errorClass)) throw error;
    const { usage, transcript } = error as { usage?: Usage; transcript?: string };
    spent = { ...spent, ...(usage && { usage }), ...(transcript !== undefined && { transcript }) };
    notes.push(`the second look did not finish: ${(error as Error).message.split("\n")[0]}`);
    for (const { line } of suspects) line.why = "The second look at this failed check did not finish.";
    return spent;
  }

  const fixes: { suspect: Suspect; file: CheckFile; why: string }[] = [];
  for (const suspect of suspects) {
    const { file, line, now } = suspect;
    const answer = answers.find((a) => a.name === file.name);
    line.why = answer ? sentence(answer.reason) : "The second look gave no answer for it.";
    // A check that never ran cannot show the page is wrong.
    if (answer?.verdict === "page-wrong" && !now.notRun) line.standing = "failed";
    if (answer?.verdict !== "check-wrong") continue;
    const { checks, rejected } = acceptChecks({ checks: [{ ...file, source: answer.source }] }, file.point ? points.length : 0);
    if (checks[0]) fixes.push({ suspect, file: checks[0], why: line.why });
    else {
      notes.push(`a corrected check was left out: ${rejected.join("; ")}`);
      line.why = "The check is wrong, and its correction was not fit to run.";
    }
  }
  if (!fixes.length) return spent;

  try {
    const signal = AbortSignal.any([run.signal, AbortSignal.timeout(CORRECTED_MS)]);
    const request: BrowseRequest = { settings: run.settings, pages: [], signIn, pictures: false, checks: { files: fixes.map((f) => f.file) }, signal };
    const before = await onBase(request);
    run.signal.throwIfAborted();
    const after = await run.workspace.browse!(request, signal);
    notes.push(...before.notes, ...after.notes);
    for (const { suspect: { file, line }, file: fixed, why } of fixes) {
      const old = before.started ? byName(lostBrowser(before.checks), file.name) : undefined;
      const now = after.started ? byName(lostBrowser(after.checks), file.name) : undefined;
      const ran = old && !old.notRun && old.status !== "skipped";
      if (!now || now.notRun || now.status !== "passed") line.why = "The check is wrong, and its correction did not pass on the new version.";
      else if (file.already !== true && !ran) line.why = "The check is wrong, and its correction could not be run on the old version.";
      else if (file.already !== true && old!.status === "passed") line.why = "The check is wrong, and its correction passes on the old version too, so it proves nothing.";
      else {
        Object.assign(line, {
          standing: ran && old.status === "passed" ? "already-true" : "proof", message: "", why, passed: true,
          corrected: await run.artifacts.write(run.runId, fixed.source),
        });
        corrections.push({ name: file.name, why, original: await run.artifacts.write(run.runId, file.source), corrected: line.corrected! });
      }
    }
  } catch (error) {
    run.signal.throwIfAborted();
    notes.push(`the corrected checks were not run: ${(error as Error).message.split("\n")[0]}`);
    for (const { suspect: { line } } of fixes) if (line.standing === "unchecked") line.why = "The check is wrong, and its correction could not be run.";
  }
  return spent;
}
