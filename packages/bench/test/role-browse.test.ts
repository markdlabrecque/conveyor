// Intent: the captain's ask that the checker's checks "pass on the right page and fail on a wrong page", and that the
// judge's verdict check-wrong comes with a correction. How a browser check is scored, and when a start is refused, is
// tested here without Docker: the browser is a stand-in that answers each version of the page from a list; the real
// Playwright run of the same starts is role-browser.journey.ts. The start, its files and its answers are the committed ones.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { join } from "node:path";
import { Engine, finals, LocalExecutor, loadDefinitions, SqliteJournal, StepError, type AgentBackend, type BrowseRequest, type Browsed, type CheckResult, type Executor, type Json, type Workspace } from "@conveyor/kernel";
import { LocalForge, TicketDeliverer } from "@conveyor/trackers";
import { checksOf, loadCases, loadStarts, materialize, pinOf, pinStarts, playedStart, runBrowserCheck, runRole } from "@conveyor/bench";
import { driveAnswering, setUpWork, watched } from "../src/run.ts";
import { exampleBackend } from "./role-support.ts";
import { browsingExecutor } from "./roles-support.ts";
import { factoryWithTwoPrompts } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const made = factoryWithTwoPrompts();
const starts = await loadStarts(await loadCases(made.factory));
const startOf0 = (id: string) => starts.find((s) => s.id === id)!;
const repo = join(made.base, "case-repo");
await materialize(startOf0("browser-checks/checker").case, repo);
const startOf = (id: string) => starts.find((s) => s.id === id)!;
const answer = (id: string, way: "right" | "wrong") => JSON.parse(readFileSync(join(startOf(id).dir, "examples", way, "output.json"), "utf8"));

/** A browser that answers the nth version of the page with the nth list of results. */
function browserAnswering(versions: (CheckResult[] | "no-app")[]): Executor {
  const inner = new LocalExecutor();
  let n = 0;
  return {
    async prepare(run): Promise<Workspace> {
      const workspace = await inner.prepare(run);
      const mine = n++;
      return new Proxy(workspace, {
        get(target, key) {
          if (key !== "browse") {
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (_request: BrowseRequest): Promise<Browsed> => {
            const v = versions[mine]!;
            return v === "no-app" ? { started: false, reason: "exit 1", shots: [], notes: [] } : { started: true, reason: "", shots: [], notes: [], checks: v };
          };
        },
      });
    },
  };
}

const result = (name: string, status: "passed" | "failed", notRun?: CheckResult["notRun"]): CheckResult => ({ name, status, message: status === "failed" ? `${name} did not find the text` : "", ...(notRun && { notRun }) });
const NAMES = ["hours-section", "weekday-hours", "weekend-closed"];
const allPass = NAMES.map((n) => result(n, "passed"));
const oneFails = (name: string) => NAMES.map((n) => result(n, n === name ? "failed" : "passed"));

async function score(versions: Parameters<typeof browserAnswering>[0], output = answer("browser-checks/checker", "right")) {
  const start = startOf("browser-checks/checker");
  const loaded = await loadDefinitions(made.factory, { commit: made.a });
  return runBrowserCheck({
    start, check: start.check.browser!, output, executor: browserAnswering(versions), definitions: loaded.definitions,
    from: repo, work: join(made.base, "w"), dir: join(made.base, "d"), runId: "browse-test",
  });
}

test("the committed checker start asks each of three wrong pages to be failed and the right page to be passed", () => {
  const pages = startOf("browser-checks/checker").check.browser!.pages;
  assert.deepEqual(pages.map((p) => [p.name, p.expect]), [["right page", "pass"], ["no hours", "fail"], ["wrong hours", "fail"], ["open at the weekend", "fail"]]);
});

test("only the answer's checks with the asked verdict are run, and one that is not fit to run is named", () => {
  const right = answer("browser-checks/judge-check-wrong", "right");
  assert.deepEqual(checksOf(right, "check-wrong").files.map((f) => f.name), ["weekday-hours"]);
  assert.deepEqual(checksOf(answer("browser-checks/judge-check-wrong", "wrong"), "check-wrong").files, []);
  const reaching = { checks: [{ name: "reads-files", verdict: "check-wrong", source: 'import { test } from "@playwright/test";\ntest("x", async () => { process.exit(0); });\n' }] };
  assert.match(checksOf(reaching, "check-wrong").rejected.join(), /reads-files: it reaches for something a check may not use/);
});

test("the checks that pass on the right page and each fail one wrong page score a pass", async () => {
  const scored = await score([allPass, oneFails("weekday-hours"), oneFails("weekday-hours"), oneFails("weekend-closed")]);
  assert.equal(scored.exitCode, 0, scored.output);
});

test("a check that passes on a wrong page scores nothing there: a version that should be failed and is not is wrong", async () => {
  const scored = await score([allPass, oneFails("weekday-hours"), allPass, oneFails("weekend-closed")]);
  assert.equal(scored.exitCode, 1);
  assert.match(scored.output, /wrong hours \(a check should fail\): WRONG/);
  assert.match(scored.output, /no hours \(a check should fail\): as expected/);
});

test("a check that fails on the right page scores a fail, and so does one that is missing from the run", async () => {
  assert.equal((await score([oneFails("hours-section"), oneFails("weekday-hours"), oneFails("weekday-hours"), oneFails("weekend-closed")])).exitCode, 1);
  assert.equal((await score([allPass.slice(1), oneFails("weekday-hours"), oneFails("weekday-hours"), oneFails("weekend-closed")])).exitCode, 1);
});

test("a check that did not run does not count as the page failing it", async () => {
  const notRun = NAMES.map((n) => result(n, "failed", "compile"));
  const scored = await score([allPass, notRun, oneFails("weekday-hours"), oneFails("weekend-closed")]);
  assert.equal(scored.exitCode, 1);
  assert.match(scored.output, /no hours \(a check should fail\): WRONG; .*did not run \(compile\)/);
});

test("a page that does not start, a browser that cannot launch and a lost runner are lost runs, never the model's; a check that does not compile is", async () => {
  const noApp = await score([allPass, "no-app", oneFails("weekday-hours"), oneFails("weekend-closed")]);
  assert.equal(noApp.exitCode, 1);
  assert.match(noApp.lost!, /no hours: the app did not start/);
  // A browser that could not launch is a plain failure in the runner's report: it must not satisfy a page that is to be failed.
  const launch = NAMES.map((n) => ({ ...result(n, "failed"), message: "browserType.launch: Executable doesn't exist" }));
  assert.match((await score([allPass, launch, oneFails("weekday-hours"), oneFails("weekend-closed")])).lost!, /no hours: hours-section lost its browser/);
  const stopped = NAMES.map((n) => result(n, "failed", "stopped"));
  assert.match((await score([allPass, oneFails("weekday-hours"), stopped, oneFails("weekend-closed")])).lost!, /wrong hours: hours-section was stopped/);
  const compile = NAMES.map((n) => result(n, "failed", "compile"));
  assert.equal((await score([compile, oneFails("weekday-hours"), oneFails("weekday-hours"), oneFails("weekend-closed")])).lost, null);
  assert.equal((await score([allPass, oneFails("weekday-hours"), oneFails("weekday-hours"), oneFails("weekend-closed")])).lost, null);
});

test("an answer with no fit check scores a fail without a browser", async () => {
  const none = await score([], { checks: [], faults: [], notes: [] });
  assert.equal(none.exitCode, 1);
  assert.equal(none.lost, null);
  assert.match(none.output, /no check fit to run/);
});

// A real failure message of the right check on the page with the wrong hours, as the judge is given it.
const FAILED = "Error: expect(locator).toContainText(expected) failed\n\nLocator: locator('body')\nExpected pattern: /Monday\\W+to\\W+Friday\\W+9:00\\W+to\\W+17:00/\nReceived string:  \"ContactVisit us at 12 Mill Road, or write to hello@cornershop.example.Opening hoursMonday to Friday, 10:00 to 16:00. Closed on Saturday and Sunday.\"\nTimeout: 5000ms\n\nCall log:\n  - Expect \"toContainText\" with timeout 5000ms\n  - waiting for locator('body')\n    9 × locator resolved to <body>…</body>\n      - unexpected value \"ContactVisit us at 12 Mill Road";
const inputWith = (message: string) => ({ ticket: { id: "BN-17" }, inputs: { checks: [{ name: "weekday-hours", newVersion: { result: "failed", message } }] } });

test("a failed check's poll count is not part of a pin, but what the page said is", () => {
  const fewer = FAILED.replace("9 × locator", "4 × locator");
  assert.notEqual(fewer, FAILED);
  assert.equal(pinOf(inputWith(fewer)), pinOf(inputWith(FAILED)));
  assert.notEqual(pinOf(inputWith(FAILED.replace("10:00 to 16:00", "10:00 to 15:00"))), pinOf(inputWith(FAILED)));
});

// The judge's call, played on the stand-in browser: pinned there, since its pictures are not the real browser's.
async function judgeOnStandIn(id: string, backend: AgentBackend) {
  const factory = factoryWithTwoPrompts();
  const executor = browsingExecutor();
  await pinStarts({ factory: factory.factory, data: join(factory.base, "pin"), definitions: factory.a, executor, starts: [id] });
  const run = await runRole({ factory: factory.factory, data: factory.data, definitions: factory.a, role: "judge", starts: [id], trials: 1, agent: backend, executor });
  return { run, factory };
}
const throwing = (error: Error): AgentBackend => ({ run: async () => { throw error; } });

test("a judge call that is not the model's fault is void and halts; its own limit and an unusable answer score a failure", async () => {
  const id = "browser-checks/judge-check-wrong";
  // The judge step swallows these two, so the journal never shows them: the played call's own error decides.
  for (const error of [new StepError("the login has expired", "refused"), new StepError("API Error: 503 service unavailable", "passing")]) {
    const { run } = await judgeOnStandIn(id, throwing(error));
    assert.equal(run.trials.length, 0);
    assert.match(run.voided[0]!.void, new RegExp(`the judge call failed \\(${error.errorClass}\\)`));
    assert.equal(run.halted !== null, true);
  }
  // The step's own limit is rethrown by the second look and ends the step, which is the model's.
  const slow: AgentBackend = { run: async () => { await new Promise((r) => setTimeout(r, 30)); throw new StepError("judge reached its limit of 20 turns", "limit", { limit: "turns", usage: { turns: 20 } }); } };
  const limit = await judgeOnStandIn(id, slow);
  assert.equal(limit.run.trials[0]!.turns, 20);
  assert.ok(limit.run.trials[0]!.durationMs > 0);
  assert.deepEqual(limit.run.voided, []);
  assert.equal(limit.run.trials[0]!.passed, false);
  assert.match(limit.run.trials[0]!.why, /the judge call failed \(limit\)/);
  // An answer that does not fit its schema is scored by the check, which finds no verdict.
  const odd = await judgeOnStandIn(id, { run: async () => ({ output: { checks: "none" }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, turns: 1 } }) });
  assert.deepEqual(odd.run.voided, []);
  assert.equal(odd.run.trials[0]!.passed, false);
});

/** Drives the start's run, with the earlier calls played, until the judge's first call is recorded or the run ends. */
async function driveJudgeStop(checker: Json | null) {
  const factory = factoryWithTwoPrompts();
  const start = (await loadStarts(await loadCases(factory.factory))).find((s) => s.id === "browser-checks/judge-check-wrong")!;
  const played = start.played.map((p) => (p.agent === "checker" && checker ? { ...p, output: checker } : p)).concat([{ agent: "reviewer", visit: 1, output: { blocking: [], notes: [], made_up: [] } }]);
  const loaded = await loadDefinitions(factory.factory, { commit: factory.a });
  const work = join(factory.base, "work");
  const { repo, forge, withProject } = await setUpWork(start.case, loaded.definitions, work);
  const store = new SqliteJournal(join(factory.base, "journal.sqlite"));
  const calls: string[] = [];
  const model = playedStart({ ...start, played, input: undefined }, exampleBackend(start, "right").backend, { input: null, drift: null, output: null, turns: null, durationMs: null, error: null }, { pinning: false });
  const backend: AgentBackend = { run: async (request) => (calls.push(request.agent.name), model.run(request)) };
  const engine = new Engine({
    store, dataDir: join(factory.base, "engine"), executor: browsingExecutor(),
    backends: { agent: watched(backend, start.case, repo, []), deliver: new TicketDeliverer((p) => new LocalForge(p.tracker!.path as string)) },
  });
  const runId = await engine.createRun({ loaded: { definitions: withProject, commit: loaded.commit }, root: work, project: `bench-${start.case.id}`, ticket: start.case.ticket });
  const { state } = await driveAnswering({ engine, store, runId, c: start.case, drive: (id) => engine.drive(id, { stopAfter: { agent: "judge", visit: 1 } }) });
  const steps = finals(await store.events(runId));
  void forge;
  return { state, calls, steps };
}

test("stopAfter on the judge ends the run right after the checks step that took the second look", async () => {
  const { state, calls, steps } = await driveJudgeStop(null);
  assert.equal(state, "cancelled");
  assert.equal(calls.filter((c) => c === "judge").length, 1);
  assert.equal(steps.at(-1)!.step, "checks");
  assert.equal((steps.at(-1)!.payload.output as { secondLook?: boolean }).secondLook, true);
  assert.equal(steps.some((s) => ["review", "deliver"].includes(s.step!)), false);
});

test("a checks step with no failed check takes no second look, so it is not a call of the judge and the run goes on", async () => {
  const passing = { checks: [{ name: "address", source: 'import { test, expect } from "@playwright/test";\n\ntest("address", async ({ page }) => {\n  await page.goto("/contact");\n  await expect(page.getByText("12 Mill Road")).toBeVisible();\n});\n', point: 1, already: true }], faults: [], notes: [] };
  const { state, calls, steps } = await driveJudgeStop(passing);
  assert.equal(state, "delivered");
  assert.equal(calls.includes("judge"), false);
  assert.equal((steps.find((s) => s.step === "checks")!.payload.output as { secondLook?: boolean }).secondLook, undefined);
});

test("a start that needs the browser is refused on the local executor, naming the starts", async () => {
  const model = exampleBackend(startOf("browser-checks/judge-page-wrong"), "right");
  await assert.rejects(
    runRole({ factory: made.factory, data: made.data, definitions: made.a, role: "judge", trials: 1, agent: model.backend }),
    /browser-checks\/judge-check-wrong, browser-checks\/judge-page-wrong, sold-out-badge\/judge-mixed need a browser, which only the Docker executor has/,
  );
  assert.deepEqual(model.calls, []);
});
