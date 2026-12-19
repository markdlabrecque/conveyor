// Intent: the captain's ask that the checker's checks "pass on the right page and fail on a wrong page", and that the
// judge's verdict check-wrong comes with a correction. How a browser check is scored, and when a start is refused, is
// tested here without Docker: the browser is a stand-in that answers each version of the page from a list; the real
// Playwright run of the same starts is role-browser.journey.ts. The start, its files and its answers are the committed ones.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { join } from "node:path";
import { LocalExecutor, loadDefinitions, type BrowseRequest, type Browsed, type CheckResult, type Executor, type Workspace } from "@foundry/kernel";
import { checksOf, loadCases, materialize, loadStarts, runBrowserCheck, runRole } from "@foundry/bench";
import { exampleBackend } from "./role-support.ts";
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

test("a page that does not start fails its version, and an answer with no fit check scores a fail without a browser", async () => {
  assert.equal((await score([allPass, "no-app", oneFails("weekday-hours"), oneFails("weekend-closed")])).exitCode, 1);
  const none = await score([], { checks: [], faults: [], notes: [] });
  assert.equal(none.exitCode, 1);
  assert.match(none.output, /no check fit to run/);
});

test("a start that needs the browser is refused on the local executor, naming the starts", async () => {
  const model = exampleBackend(startOf("browser-checks/judge-page-wrong"), "right");
  await assert.rejects(
    runRole({ factory: made.factory, data: made.data, definitions: made.a, role: "judge", trials: 1, agent: model.backend }),
    /browser-checks\/judge-check-wrong, browser-checks\/judge-page-wrong need a browser, which only the Docker executor has/,
  );
  assert.deepEqual(model.calls, []);
});
