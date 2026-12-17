// Intent: FOUN-48 piece 1 - on a played GitLab and a played model, a change that shows in the app is photographed
// between verify and review, the pair is uploaded and shown in a short "Before and after" section of the merge
// request, a new version that does not start goes to the fixer for 2 rounds, a rework is photographed again, a revision
// posts fresh pictures compared with the newest target branch, and replay calls no model. The factory, engine, git, gates,
// tracker client and upload are real; the model and the host are played, and the app and its browser are a stand-in
// (their own journeys are packages/sandbox/test/browser.journey.ts and registry-browser.journey.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { before, describe, test } from "node:test";
import { parseJunit, replay, StepError, type CheckResult, type Measure, type TestRun } from "@foundry/kernel";
import { Browsers, PAGES, SETTINGS, prepared } from "./browser-stand-in.ts";
import { played } from "./harness.ts";
import { BROKEN, FIXED, REVISED } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

async function delivered(browsers: Browsers, play: Parameters<typeof played>[1] = {}, settings = SETTINGS) {
  const t = await played("gitlab", { points: ["A support person finds a user by email"], pages: PAGES, ...play }, ["alice"], undefined, settings, undefined, { executor: browsers, repo: prepared });
  const run = t.start();
  await run.tick();
  if (process.env.DBG) console.log("WARN", run.warnings);
  return { t, run };
}
const stepOrder = async (run: { events: () => Promise<{ type: string; step?: string | null }[]> }) =>
  (await run.events()).filter((e) => e.type === "step.started").map((e) => e.step as string);

describe("the browser step on a played GitLab", () => {
  test("the plan comment shows points and pages; the merge request shows the pair; replay calls no model", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers);
    const plan = t.ours().at(-1)!;
    assert.match(plan, /Acceptance points: .*A support person finds a user by email/);
    assert.match(plan, /Pages to look at in a browser: .*\/support/);
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();

    const [first] = await run.runs();
    assert.equal(first!.state, "delivered");
    const order = await stepOrder(run);
    assert.ok(order.indexOf("verify") < order.indexOf("browse") && order.indexOf("browse") < order.indexOf("review"), order.join(" "));
    assert.deepEqual(browsers.started, ["old:true", "new:true"], "one app at a time, the old one first, and not again when the review changed nothing");
    assert.deepEqual(t.hosted.refusals ?? [], []);

    const description: string = t.hosted.merges[0].description;
    assert.match(description, /\*\*Before and after\*\*/);
    assert.ok(description.indexOf("**Before and after**") < description.indexOf("<details><summary>For agents</summary>"));
    assert.match(description, /<details open><summary>Desktop, 1280 px wide<\/summary>[\s\S]*!\[Before\]\(.*\/uploads\/[0-9a-f]{32}\/[^)]*desktop-before\.png\)/);
    assert.match(description, /<details><summary>Phone, 390 px wide<\/summary>/);
    assert.equal(t.hosted.uploads.size, 4);
    for (const file of t.hosted.uploads.values()) assert.deepEqual([...file.bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    const calls = t.model.calls.length;
    assert.deepEqual((await replay(run.engine, first!.runId)).difference, null);
    assert.equal(t.model.calls.length, calls, "replay called the model");
  });

  test("the implementer's pages replace the planner's", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers, { implementPages: [{ address: "/support/lookup", name: "lookup", signIn: false }] });
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.deepEqual(browsers.requests[0]!.pages.map((p) => p.address), ["/support/lookup"]);
    assert.match(t.hosted.merges[0].description, /\/support\/lookup/);
  });

  test("a new version that does not start goes to the fixer for 2 rounds, then to a person", async () => {
    const browsers = new Browsers(() => false);
    const { t, run } = await delivered(browsers);
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "needs_person");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 2);
    assert.ok(!(await stepOrder(run)).includes("review"), "a broken app is not reviewed");
    assert.equal(t.pulls(), 0);
  });

  test("a fixer's round that makes the app start continues to review and delivery", async () => {
    const browsers = new Browsers((source) => source === FIXED);
    const { t, run } = await delivered(browsers, { writes: [BROKEN, FIXED] });
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 1);
    assert.match(t.hosted.merges[0].description, /\*\*Before and after\*\*/);
  });

  test("a rework after review is photographed again, and the pictures of the reworked code are the ones delivered", async () => {
    const browsers = new Browsers();
    // The first look shows nothing different; only the look after the rework shows the change.
    browsers.looks = (nth) => (nth === 1 ? "before" : "after");
    const { t, run } = await delivered(browsers, { blocking: [["The slug is not trimmed."]], writes: [FIXED, REVISED] });
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.deepEqual(browsers.started, ["old:true", "new:true", "old:true", "new:true"], "the step ran again after the rework");
    const description: string = t.hosted.merges[0].description;
    assert.doesNotMatch(description, /No visible difference/);
    assert.match(description, /!\[After\]\(/);
    assert.equal(t.hosted.uploads.size, 4);
  });

  test("a new version that does not start after a rework goes to the fixer for 2 rounds, then to a person", async () => {
    const browsers = new Browsers((_, nth) => nth === 1);
    const { t, run } = await delivered(browsers, { blocking: [["The slug is not trimmed."]], writes: [FIXED, REVISED] });
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "needs_person");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 3, "the rework, then 2 rounds for the app that did not start");
    assert.equal(t.pulls(), 0);
  });

  test("a change to no visible file is not photographed and the delivery says so in one line", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers, {}, SETTINGS.replace('["src/**"]', '["app/**"]'));
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.deepEqual(browsers.started, []);
    assert.equal(t.hosted.uploads.size, 0);
    assert.doesNotMatch(t.hosted.merges[0].description, /Before and after/);
    assert.match(t.hosted.merges[0].description, /Browser: .*(nothing|No file)/i);
  });

  test("an app that starts in neither version is not verified, and the change is delivered with one line", async () => {
    const browsers = new Browsers(() => false, false);
    const { t, run } = await delivered(browsers);
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.match(t.hosted.merges[0].description, /Browser: Not verified in a browser: neither the old nor the new version started\./);
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 0);
  });

  test("a revision posts fresh pictures, compared with the newest target branch", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers);
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    t.pushAs("main", { "NOTES.md": "Newer.\n" }, "docs: add a note");
    const before = t.hosted.uploads.size;
    t.say("alice", "/foundry revise Treat underscores as separators too.");
    await run.tick();
    const revision = (await run.runs()).find((r) => r.workflow.startsWith("revise"))!;
    assert.equal(revision.workflow, "revise-and-merge-base-browser");
    assert.equal(revision.state, "delivered");
    assert.equal(t.hosted.git("show", `${t.branch}:src/slug.js`), REVISED.trim());
    assert.equal(t.hosted.uploads.size, before + 4);
    assert.match(t.ours().at(-1)!, /Before and after/);
    assert.match(t.ours().at(-1)!, /!\[After\]\(.*\/uploads\//);
    assert.equal(browsers.bases.at(-1), t.head("main"), "the old pictures show the target branch, so that its own changes are not shown as the revision's");
    assert.notEqual(browsers.bases.at(-1), t.head(t.branch), "not from the branch's own tip");
  });
});

// Intent: FOUN-48 piece 2 - after the pictures, the project's own tests run as an ordinary gate on both versions and a new
// failure goes to the fixer; the ticket's checks, written by a checker that never sees the implementer's notes, run on both
// versions, and what passes before the change is not proof. The model and the host are played, and so is the browser: it
// answers as a Registry run measured it (55 tests, 4 failing before: T12-03, 09, 11 and 12, as AFCR-32 records).
const OLD_FAILURES = ["T12-03", "T12-09", "T12-11", "T12-12"];
const junit = (failing: string[]): TestRun => {
  const names = [...Array.from({ length: 50 }, (_, i) => `T${String(i + 1).padStart(2, "0")}-01 passes`), ...OLD_FAILURES.map((n) => `${n} fails`), "T99-01 skipped"];
  const cases = names.map((name) => {
    const bad = failing.some((id) => name.startsWith(id)) || (failing.includes("T05-01") && name.startsWith("T05-01"));
    return `<testcase classname="e2e/suite.spec.ts" name="${name}">${bad ? '<failure message="expected 1 to be 2"/>' : name.includes("skipped") ? "<skipped/>" : ""}</testcase>`;
  });
  const report = parseJunit(`<testsuites><testsuite name="e2e" tests="${names.length}">${cases.join("")}</testsuite></testsuites>`);
  return { exitCode: failing.length ? 1 : 0, output: "", report };
};
const GOOD = (name: string) => ({
  name, point: 1, already: false, source: `import { test, expect } from "@playwright/test";\ntest("${name}", async ({ page }) => {\n  await page.goto("/support");\n  await expect(page.getByText("Tier")).toBeVisible();\n});\n`,
});
const result = (name: string, status: "passed" | "failed", message = ""): CheckResult => ({ name, status, message });
const SECRET_NOTE = "Slugs no longer keep extra spaces.";
const TESTS = 'tests: { run: "npx playwright test --retries=0 --reporter=junit", report: { format: "junit", path: "results/junit.xml" } }';
const withSettings = (extra: string) => SETTINGS.replace('playwright: "1.59.1" }', `playwright: "1.59.1", ${extra} }`);
const approve = async (t: { say: (l: "alice", b: string) => void; plan: () => string }, run: { tick: () => Promise<void> }) => {
  t.say("alice", `/foundry approve ${t.plan()}`);
  await run.tick();
};

describe("the project's tests and the ticket's checks in the browser step", () => {
  test("the four tests that already failed on the old version are not charged, and the line says so", async () => {
    const browsers = new Browsers();
    browsers.tests = () => junit(OLD_FAILURES);
    const { t, run } = await delivered(browsers, {}, withSettings(TESTS));
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 0);
    const description: string = t.hosted.merges[0].description;
    assert.match(description, /- Browser tests: 50 passed, 0 new failures, 4 already failing before\./);
    assert.ok(description.indexOf("Browser tests:") < description.indexOf("<details><summary>For agents</summary>"));
    assert.match(description, /Browser test already failing before: e2e\/suite\.spec\.ts > T12-09 fails/);
    assert.equal(browsers.requests.find((r) => r.tests)!.tests!.report, "results/junit.xml");
  });

  test("a test that fails on the new version and passed before goes to the fixer; the fixed code ends the run delivered", async () => {
    const browsers = new Browsers();
    // The implementer's first version passes the gates but breaks T05-01 in the browser; the fixer's does not.
    browsers.tests = (side, _nth, source) => junit(side === "new" && source !== FIXED ? [...OLD_FAILURES, "T05-01"] : OLD_FAILURES);
    const { t, run } = await delivered(browsers, { writes: [REVISED, FIXED] }, withSettings(TESTS));
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 1);
    const fixer = t.model.calls.find((c) => c.agent === "fixer")!;
    assert.match(JSON.stringify(fixer.input.inputs.browse), /tests failed that passed before: e2e\/suite\.spec\.ts > T05-01/);
    assert.match(t.hosted.merges[0].description, /- Browser tests: 50 passed, 0 new failures/);
  });

  test("a new failure that no fix removes stops the run, as a failed gate does", async () => {
    const browsers = new Browsers();
    browsers.tests = (side) => junit(side === "new" ? [...OLD_FAILURES, "T05-01"] : OLD_FAILURES);
    const { t, run } = await delivered(browsers, {}, withSettings(TESTS));
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "needs_person");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 2);
    assert.equal(t.pulls(), 0);
    assert.match(t.ours().at(-1)!, /tests failed that passed before: .*T05-01/);
  });

  test("a failure that does not come back on a fresh app is unstable and blocks nothing", async () => {
    const browsers = new Browsers();
    let looks = 0;
    browsers.tests = (side) => junit(side === "new" && ++looks === 1 ? [...OLD_FAILURES, "T05-01"] : OLD_FAILURES);
    const { t, run } = await delivered(browsers, {}, withSettings(TESTS));
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 0);
    assert.match(t.hosted.merges[0].description, /1 unstable/);
  });

  // Intent: FOUN-58 - a lost browser spends no fix round, and the change request says what was not judged.
  test("tests whose browser was lost on every run are delivered as not judged, with no fix round", async () => {
    const browsers = new Browsers();
    browsers.tests = (side) => ({ ...junit(side === "new" ? [...OLD_FAILURES, "T05-01"] : OLD_FAILURES), ...(side === "new" && { lost: "the browser server stopped with exit code 137" }) });
    const { t, run } = await delivered(browsers, {}, withSettings(TESTS));
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 0);
    const description: string = t.hosted.merges[0].description;
    assert.match(description, /- Browser tests: .* 0 new failures, 4 already failing before, 1 not judged \(the browser was lost\)\./);
    assert.match(description, /Browser test not judged, the browser was lost: e2e\/suite\.spec\.ts > T05-01/);
    assert.match(description, /the browser server stopped with exit code 137/);
  });

  test("a check that passes on the old version is listed as already true, not as proof; a failure that does not repeat is unstable", async () => {
    const browsers = new Browsers();
    browsers.checks = (side, nth) => [
      result("shows-tier", side === "old" ? "failed" : "passed"),
      result("page-loads", "passed"),
      // The first run of the new version fails it, and so does the first run of the step again after the review's rework.
      result("flaky", side === "new" && (nth === 1 || nth === 3) ? "failed" : "passed", "timed out"),
    ];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier"), GOOD("page-loads"), GOOD("flaky")] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 0, "an unstable check goes to no one");
    const description: string = t.hosted.merges[0].description;
    // All three test the one point, so the worst of them counts.
    assert.match(description, /- Ticket points: 0 of 1 met; 1 could not check\./);
    assert.match(description, /\*\*Could not check\*\*\n\n- A support person finds a user by email: Its check failed once and then passed\./);
    assert.ok(description.indexOf("Ticket points:") < description.indexOf("<details><summary>For agents</summary>"));
    assert.match(description, /Ticket check page-loads \(point 1\): already true before/);
    assert.match(description, /Ticket check flaky \(point 1\): unstable, blocks nothing/);
    // The old version and the new one each had the checks once, and the failure was run again on a fresh app of the new one.
    assert.deepEqual(browsers.requests.filter((r) => r.checks).map((r) => r.checks!.only ?? "all"), ["all", "all", ["flaky"]]);
  });

  test("a check that fails on the new version twice reaches the fixer, whose fix ends the run delivered", async () => {
    const browsers = new Browsers();
    browsers.checks = (side, _n, source) => [result("shows-tier", side === "old" || source !== FIXED ? "failed" : "passed", "Tier column not visible")];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")], writes: [REVISED, FIXED] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 1);
    const fixer = t.model.calls.find((c) => c.agent === "fixer")!;
    assert.match(fixer.input.inputs["checks.reason"], /shows-tier: Tier column not visible/);
    assert.match(t.hosted.merges[0].description, /- Ticket points: 1 of 1 met \(1 by this change\)\./);
  });

  test("a check still failing after 2 rounds opens the merge request with 'Not met' above the picture", async () => {
    const browsers = new Browsers();
    browsers.checks = (side) => [result("shows-tier", "failed", "Tier column not visible")];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")], writes: [FIXED, REVISED, FIXED] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 2, "2 rounds, and the rework changed nothing so the checks were not judged again");
    assert.equal(t.model.calls.filter((c) => c.agent === "judge").length, 1, "the page is blamed once; later rounds take that as given");
    const description: string = t.hosted.merges[0].description;
    assert.match(description, /\*\*Not met\*\*\n\n- A support person finds a user by email: The page does not show it\./);
    assert.ok(description.indexOf("**Not met**") < description.indexOf("**Before and after**"));
  });

  test("with unmet set to stop, a check still failing after 2 rounds ends the run needing a person, with the reason", async () => {
    const browsers = new Browsers();
    browsers.checks = () => [result("shows-tier", "failed", "Tier column not visible")];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")], writes: [FIXED, REVISED, FIXED] }, withSettings('unmet: "stop"'));
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "needs_person");
    assert.equal(t.pulls(), 0);
    assert.match(t.ours().at(-1)!, /shows-tier: Tier column not visible/);
  });

  test("the checker's visual fault goes to the fixer once, and text that newly overlaps is in the measured list it is given", async () => {
    const browsers = new Browsers();
    // The new version puts the Tier heading over the Maintained heading on a wide screen, as merge request 289's column did.
    browsers.measure = (side, view) => (side === "new" && view === "desktop" ? { sideways: false, overlaps: ['"Maintained" over "Tier"'] } : { sideways: false, overlaps: [] });
    browsers.checks = () => [result("shows-tier", "passed")];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")], faults: ["The Tier heading sits over the Maintained heading."] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    const checker = t.model.calls.find((c) => c.agent === "checker")!;
    assert.deepEqual(checker.input.inputs.browse.measured, [{ page: "support", view: "desktop", kind: "overlap", detail: '"Maintained" over "Tier"' }]);
    const fixer = t.model.calls.filter((c) => c.agent === "fixer");
    assert.equal(fixer.length, 1, "named once, and the fix is its answer");
    assert.match(JSON.stringify(fixer[0]!.input), /visual fault: The Tier heading sits over the Maintained heading/);
    assert.match(t.hosted.merges[0].description, /Measured, new in this change: support \(desktop\): "Maintained" over "Tier"/);
  });

  // Intent: FOUN-48's approved plan - the checker gets the before and after pictures it is asked to judge.
  test("the checker is given each before and after picture itself, named by page, width and side, and no other agent is", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")] });
    await approve(t, run);
    const checker = t.model.calls.find((c) => c.agent === "checker")!;
    assert.deepEqual(checker.pictures?.map((p) => p.label), [
      "Picture: support, desktop (1280 px wide), before the change.",
      "Picture: support, desktop (1280 px wide), after the change.",
      "Picture: support, phone (390 px wide), before the change.",
      "Picture: support, phone (390 px wide), after the change.",
    ]);
    // The bytes are the pictures the step kept, each named by its own hash.
    for (const picture of checker.pictures!) assert.equal(createHash("sha256").update(picture.png!).digest("hex"), picture.artifact);
    assert.deepEqual(checker.pictures!.map((p) => p.artifact), checker.input.inputs.browse.pictures.flatMap((p: any) => [p.before.artifact, p.after.artifact]));
    assert.ok(t.model.calls.filter((c) => c.agent !== "checker").every((c) => c.pictures === undefined), "no check failed, so no second look had them either");
  });

  test("the checker never sees the implementer's notes, and no check is in the working copy or in what another agent is given", async () => {
    const browsers = new Browsers();
    browsers.checks = () => [result("shows-tier", "failed", "x")];
    const check = GOOD("shows-tier");
    const { t, run } = await delivered(browsers, { checks: [check] });
    await approve(t, run);
    const checker = t.model.calls.find((c) => c.agent === "checker")!;
    assert.deepEqual(Object.keys(checker.input.inputs).sort(), ["browse", "diff", "plan"], "the plan, the diff and the browser findings; never implement");
    const judge = t.model.calls.find((c) => c.agent === "judge")!;
    assert.deepEqual(Object.keys(judge.input.inputs).sort(), ["checks", "diff", "pages", "points"]);
    assert.doesNotMatch(JSON.stringify(judge.input), new RegExp(SECRET_NOTE));
    assert.equal(checker.input.inputs.implement, undefined);
    assert.doesNotMatch(JSON.stringify(checker.input), new RegExp(SECRET_NOTE));
    for (const call of t.model.calls.filter((c) => c.agent !== "checker" && c.agent !== "judge")) {
      assert.doesNotMatch(JSON.stringify(call.input), /@playwright\/test/, `${call.agent} was given the checks' code`);
    }
    // The checks reached the browser only as a request; the worktree has no file of theirs.
    assert.ok(browsers.requests.filter((r) => r.checks).every((r) => r.checks!.files[0]!.source === check.source));
    assert.equal(t.hosted.git("ls-tree", "-r", "--name-only", t.branch).split("\n").filter((f: string) => /\.spec\.[mc]?[jt]s$/.test(f)).length, 0, "no check file is on the branch");
    assert.doesNotMatch(t.hosted.git("show", `${t.branch}:src/slug.js`), /playwright/);
  });

  test("a check that is not fit to run is left out, and one more fresh check is never written by the implementer", async () => {
    const browsers = new Browsers();
    browsers.checks = () => [];
    const { t, run } = await delivered(browsers, { checks: [{ name: "reaches-out", source: 'import fs from "node:fs";\ntest("x", async () => {});' }] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.deepEqual(browsers.requests.filter((r) => r.checks), [], "nothing was run");
  });

  test("nothing visible changed: no checker is called", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")] }, SETTINGS.replace('["src/**"]', '["app/**"]'));
    await approve(t, run);
    assert.equal(t.model.calls.filter((c) => c.agent === "checker").length, 0);
  });
});

// Intent: FOUN-70's approved plan, its "Done when" list - a failed ticket check gets a second look before anything is said
// to be not met, and results are by approved point. The model, the host and the browser are played; #301's checks, its
// correction and what each did on both versions are the planning trial's own readings.
const TICKET_301 = JSON.parse(readFileSync(new URL("./fixtures/ticket-301.json", import.meta.url), "utf8")) as {
  points: string[];
  checks: { name: string; point: number; already: boolean; source: string; old: Reading; new: Reading }[];
  corrected: { name: string; source: string; old: Reading; new: Reading };
};
type Reading = { status: "passed" | "failed"; message: string };
const WRITTEN_301 = TICKET_301.checks.map(({ name, point, already, source }) => ({ name, point, already, source }));
const CORRECTION = { name: TICKET_301.corrected.name, verdict: "check-wrong", reason: "The page has two links to the edit page, the button and Add links.", source: TICKET_301.corrected.source };
/** What #301's checks did: each file answers by its source, so a corrected one answers as the correction did. */
const readings301 = (oldAs: (reading: Reading, corrected: boolean) => Reading = (r) => r) => (side: "old" | "new", _n: number, _s: string, names: string[], files: { name: string; source: string }[]) =>
  names.map((name): CheckResult => {
    const corrected = files.find((f) => f.name === name)!.source === TICKET_301.corrected.source;
    const reading = corrected ? TICKET_301.corrected : TICKET_301.checks.find((c) => c.name === name)!;
    return { name, ...(side === "old" ? oldAs(reading.old, corrected) : reading.new) };
  });
const agents = (t: { model: { calls: { agent: string }[] } }, name: string) => t.model.calls.filter((c) => c.agent === name).length;
const two = { points: ["The list shows each tier", "Clicking a tier filters the list"] };
const both = [GOOD("shows-tier"), { ...GOOD("filters"), point: 2 }];

describe("a ticket check that fails gets a second look", () => {
  test("#301's recorded checks give 4 of 4 met with no fix round, and replay calls no model", async () => {
    const browsers = new Browsers();
    browsers.checks = readings301();
    const { t, run } = await delivered(browsers, { points: TICKET_301.points, checks: WRITTEN_301, judge: () => [CORRECTION] });
    await approve(t, run);
    const [first] = await run.runs();
    assert.equal(first!.state, "delivered");
    assert.equal(agents(t, "fixer"), 0);
    assert.equal(agents(t, "judge"), 1);
    const asked = t.model.calls.find((c) => c.agent === "judge")!.input.inputs.checks;
    assert.deepEqual(asked.map((c: any) => [c.name, c.point, c.markedAlreadyTrue, c.oldVersion.result, c.newVersion.result]),
      [["labels-do-not-say-project", 3, false, "failed", "failed"]]);
    assert.match(asked[0].newVersion.message, /Received: 2\n/);
    const description: string = t.hosted.merges[0].description;
    assert.ok(description.includes("- Ticket points: 4 of 4 met (3 by this change, 1 already true before).\n"), description);
    assert.doesNotMatch(description, /\*\*Not met\*\*|\*\*Could not check\*\*/);
    // The correction is told, with where both texts are kept.
    const kept = /Ticket check labels-do-not-say-project was corrected: The page has two links .* artifacts, ([0-9a-f]+) as written and ([0-9a-f]+) as corrected/.exec(description)!;
    assert.match(await run.engine.artifacts.read(first!.runId, kept[1]!), /toHaveCount\(1\);\n {2}await expect\(editLink\)/);
    assert.equal(await run.engine.artifacts.read(first!.runId, kept[2]!), TICKET_301.corrected.source);
    // The correction ran on both versions, alone.
    assert.deepEqual(browsers.requests.filter((r) => r.checks?.files[0]!.source === TICKET_301.corrected.source).length, 2);

    const calls = t.model.calls.length;
    assert.deepEqual((await replay(run.engine, first!.runId)).difference, null);
    assert.equal(t.model.calls.length, calls, "replay called the model");
  });

  test("a point that is really not met reaches the fixer and ends 'Not met', with the point and reason above the pictures", async () => {
    const browsers = new Browsers();
    browsers.checks = (side, _n, _s, names) => names.map((name) => result(name, name === "filters" ? "failed" : side === "old" ? "failed" : "passed", "no filter appears"));
    const { t, run } = await delivered(browsers, { ...two, checks: both, writes: [FIXED, REVISED, FIXED], judge: () => [{ name: "filters", verdict: "page-wrong", reason: "Clicking a tier leaves every row." }] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    const fixer = t.model.calls.find((c) => c.agent === "fixer")!;
    assert.match(fixer.input.inputs["checks.reason"], /filters: no filter appears\n {2}Approved point: Clicking a tier filters the list\n {2}Second look: Clicking a tier leaves every row\./);
    assert.doesNotMatch(fixer.input.inputs["checks.reason"], /shows-tier/);
    const description: string = t.hosted.merges[0].description;
    assert.match(description, /- Ticket points: 1 of 2 met \(1 by this change\); 1 not met\./);
    assert.match(description, /\*\*Not met\*\*\n\n- Clicking a tier filters the list: Clicking a tier leaves every row\./);
    assert.ok(description.indexOf("**Not met**") < description.indexOf("**Before and after**"));
  });

  test("a fix that changes no file gets no second round", async () => {
    const browsers = new Browsers();
    browsers.checks = () => [result("shows-tier", "failed", "Tier column not visible")];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(agents(t, "fixer"), 1);
    assert.match(t.hosted.merges[0].description, /\*\*Not met\*\*/);
  });

  test("with unmet set to stop, a fix that changes no file ends the run needing a person after one round", async () => {
    const browsers = new Browsers();
    browsers.checks = () => [result("shows-tier", "failed", "Tier column not visible")];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")] }, withSettings('unmet: "stop"'));
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "needs_person");
    assert.equal(agents(t, "fixer"), 1);
    assert.equal(t.pulls(), 0);
  });

  test("a correction that passes on both versions, for a point not marked already true, ends 'Could not check'", async () => {
    const browsers = new Browsers();
    browsers.checks = readings301((reading, corrected) => (corrected ? TICKET_301.corrected.new : reading));
    const { t, run } = await delivered(browsers, { points: TICKET_301.points, checks: WRITTEN_301, judge: () => [CORRECTION] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(agents(t, "fixer"), 0);
    assert.match(t.hosted.merges[0].description, /\*\*Could not check\*\*\n\n- Neither of them says "project": The check is wrong, and its correction passes on the old version too, so it proves nothing\./);
  });

  test("a check that does not compile goes to the second look and leaves the others' results alone", async () => {
    const browsers = new Browsers();
    browsers.checks = (side, _n, _s, names) => names.map((name) => (name === "filters"
      ? { ...result(name, "failed", "SyntaxError: Unexpected token"), notRun: "compile" as const } : result(name, side === "old" ? "failed" : "passed")));
    // Even a second look that blames the page cannot make a check that never ran a failure.
    const { t, run } = await delivered(browsers, { ...two, checks: both });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(agents(t, "fixer"), 0);
    assert.equal(t.model.calls.find((c) => c.agent === "judge")!.input.inputs.checks[0].newVersion.result, "did not run");
    assert.match(t.hosted.merges[0].description, /- Ticket points: 1 of 2 met \(1 by this change\); 1 could not check\./);
  });

  test("a failed sign-in, or a lost browser, is 'Could not check' with no second look and no fixer", async () => {
    for (const failure of [{ ...result("shows-tier", "failed"), notRun: "sign-in" as const }, result("shows-tier", "failed", "browserType.launch: Target page, context or browser has been closed")]) {
      const browsers = new Browsers();
      browsers.checks = () => [failure];
      const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")] });
      await approve(t, run);
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.deepEqual([agents(t, "fixer"), agents(t, "judge")], [0, 0]);
      assert.match(t.hosted.merges[0].description, failure.notRun ? /email: The test sign-in did not work\./ : /email: The browser was lost while it ran\./);
    }
  });

  test("a second look that fails still delivers, and its points could not be checked", async () => {
    const browsers = new Browsers();
    browsers.checks = () => [result("shows-tier", "failed", "Tier column not visible")];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")], judge: () => { throw new Error("the model gave no answer"); } });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(agents(t, "fixer"), 0);
    assert.match(t.hosted.merges[0].description, /\*\*Could not check\*\*\n\n- A support person finds a user by email: The second look at this failed check did not finish\./);
  });

  test("a usage limit at the second look parks the run, as at any agent", async () => {
    const browsers = new Browsers();
    browsers.checks = () => [result("shows-tier", "failed", "Tier column not visible")];
    const limit = () => { throw new StepError("usage limit reached", "limit", { resumeAt: Date.now() + 3_600_000 }); };
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")], judge: limit });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "parked");
    assert.equal(t.pulls(), 0);
  });

  test("a checker that fails still delivers, and every point could not be checked", async () => {
    const browsers = new Browsers();
    // No point number: the answer does not match the checker's schema.
    const { t, run } = await delivered(browsers, { checks: [{ name: "shows-tier", source: GOOD("shows-tier").source }] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.match(t.hosted.merges[0].description, /- A support person finds a user by email: The checker did not finish, so no check was written\./);
  });

  test("a check that passed and fails after a rework is a real failure, with no second look", async () => {
    const browsers = new Browsers();
    browsers.checks = (side, _n, source) => [result("shows-tier", side === "old" || source === REVISED ? "failed" : "passed", "Tier column not visible")];
    const { t, run } = await delivered(browsers, { checks: [GOOD("shows-tier")], blocking: [["The slug is not trimmed."]], writes: [FIXED, REVISED, FIXED] });
    await approve(t, run);
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(agents(t, "judge"), 0);
    const fix = t.model.calls.filter((c) => c.agent === "fixer").at(-1)!;
    assert.match(fix.input.inputs["checks.reason"], /It passed before the last change and fails now\./);
    assert.match(t.hosted.merges[0].description, /- Ticket points: 1 of 1 met \(1 by this change\)\./);
  });
});
