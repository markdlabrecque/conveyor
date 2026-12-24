// Intent: FOUN-13 piece 2 (gate-truth). A gate failing at baseline is excused by
// name only when no test report can say better. With a report, a change that
// breaks another test is charged (the proven case: one test failing on the base
// commit, a change breaking the only other test, ended as delivered); an old
// failure is still not charged; a gate that differs when run again costs no fix
// round; reports are untrusted data.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compareTests, parseJunit, SqliteJournal, stats } from "@conveyor/kernel";
import { judge, settle, UNNAMED } from "../src/gates.ts";
import { commitAll, git, runsIn, sandbox, write, type Sandbox } from "./support.ts";

const junit = (cases: string) => `<?xml version="1.0"?>\n<testsuites>\n<testsuite name="s">\n${cases}\n</testsuite>\n</testsuites>`;
const REPORT = ".git/report.xml";

test("a JUnit report is read per test: failures, skips, escapes and duplicates", () => {
  const report = parseJunit(junit(`
    <testcase name="passes" classname="outer"/>
    <testcase name="fails &lt;&amp; more" classname="outer"><failure type="x" message="1 == 2">stack here</failure></testcase>
    <testcase name="skipped" classname="outer"><skipped message="true"/></testcase>
    <testcase name="errors" classname="outer"><error>boom
second line</error></testcase>
    <testcase name="passes" classname="outer"/>`));
  assert.deepEqual(report?.tests, {
    "outer > passes": "passed", "outer > fails <& more": "failed", "outer > skipped": "skipped",
    "outer > errors": "failed", "outer > passes #2": "passed",
  });
  assert.deepEqual(report?.messages, { "outer > fails <& more": "1 == 2", "outer > errors": "boom" });
  assert.equal(parseJunit("not xml"), null);
  assert.equal(parseJunit(junit("")), null);
});

test("a report is untrusted: text inside CDATA is not a test, and names and messages are cut and cleaned", () => {
  const report = parseJunit(junit(`
    <testcase name="real" classname="c"><failure message="${"m".repeat(5000)}"><![CDATA[<testcase name="planted" classname="c"/>]]></failure></testcase>
    <testcase name="${"n".repeat(5000)}&#7;ctl" classname="c"/>`));
  assert.deepEqual(Object.keys(report!.tests).map((id) => id.length <= 310), [true, true]);
  assert.ok(!("c > planted" in report!.tests));
  assert.ok(report!.messages["c > real"]!.length <= 600);
  assert.ok(!Object.keys(report!.tests).some((id) => /[\u0000-\u001f]/.test(id)));
});

test("tests are compared with the base commit: new failures, old failures, removed and newly skipped", () => {
  const was = { a: "failed", b: "passed", c: "passed", d: "passed" } as const;
  const now = { a: "failed", b: "failed", d: "skipped", e: "failed" } as const;
  assert.deepEqual(compareTests(was, now), { newFailures: ["b", "e"], preexisting: ["a"], removed: ["c"], newlySkipped: ["d"] });
});

test("judging: an old failure is excused only by name when neither run names its tests", () => {
  const failing = { exitCode: 1, report: null };
  const tested = (tests: { [id: string]: "passed" | "failed" | "skipped" }) => ({ exitCode: 1, report: { tests, messages: {}, truncated: false } });
  // The proven case.
  assert.deepEqual(judge(tested({ a: "failed", b: "failed" }), { failed: true, tests: { a: "failed", b: "passed" } }).charged, ["b"]);
  // Unchanged old failure: not charged.
  const same = judge(tested({ a: "failed", b: "passed" }), { failed: true, tests: { a: "failed", b: "passed" } });
  assert.deepEqual([same.charged, same.preexisting, same.unchecked], [[], ["a"], false]);
  // No report: still excused, and said so.
  const unreported = judge(failing, { failed: true });
  assert.deepEqual([unreported.charged, unreported.unchecked], [[], true]);
  // A report that went missing where the baseline had one, and a crash that names no test, are charged.
  assert.deepEqual(judge(failing, { failed: true, tests: { a: "failed" } }).charged, [UNNAMED]);
  assert.deepEqual(judge(tested({ a: "passed" }), { failed: true, tests: { a: "failed" } }).charged, [UNNAMED]);
  // A gate that passed at baseline is charged whole.
  assert.deepEqual(judge(failing, { failed: false }).charged, [UNNAMED]);
});

test("a second run that differs charges only what failed both times", () => {
  const one = (...charged: string[]) => ({ charged, preexisting: [], unchecked: false, removed: [], newlySkipped: [] });
  assert.deepEqual(settle(one("a", "b"), one("b", "c")), { charged: ["b"], unstable: ["a", "c"] });
  assert.deepEqual(settle(one("a"), one()), { charged: [], unstable: ["a"] });
  assert.deepEqual(settle(one("a"), one("a")), { charged: ["a"], unstable: [] });
});

/** A project of two tests, a report beside the gate, and a change script that edits the second one's subject. */
function tested(box: Sandbox, gate: string, files: { [path: string]: string } = {}) {
  const dir = join(box.base, "tested");
  mkdirSync(dir);
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, {
    "package.json": '{"type":"module"}\n',
    "value.js": "export const value = 1;\n",
    "old.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("an old failure", () => assert.equal(1, 2));\n`,
    "value.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { value } from "./value.js";\ntest("the value is one", () => assert.equal(value, 1));\n`,
    ...files,
  });
  commitAll(dir, "chore: start");
  write(box.factory, {
    "factory/projects/tested.ts": `import { project } from "@conveyor/kernel";
export default project("tested", {
  repo: "../tested", environment: "node-24", workflow: "fix-and-test",
  gates: [${gate}],
});\n`,
  });
  commitAll(box.factory, "chore: add the tested project");
}

const REPORTED = `{ name: "test", run: "env -u NODE_TEST_CONTEXT node --test --test-reporter=junit --test-reporter-destination=${REPORT}", report: { format: "junit", path: "${REPORT}" } }`;

async function journal<T>(box: Sandbox, read: (store: SqliteJournal) => Promise<T>): Promise<T> {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}
const finished = (box: Sandbox, runId: string) => journal(box, async (store) => (await store.events(runId))
  .filter((e) => e.type === "step.finished" && e.payload.final).map((e) => ({ step: e.step!, status: e.payload.status as string, output: e.payload.output as any })));

function start(box: Sandbox, ticket: string) {
  const result = box.cli(["run", "--project", "tested", "--ticket", ticket]);
  const [run] = runsIn(result.out);
  assert.ok(run, result.err + result.out);
  return { ...run, out: result.out };
}

test("with one test failing at baseline, a change that breaks the only other test gets a fix round, then needs a person", async () => {
  const box = sandbox();
  tested(box, REPORTED);
  box.scripts("echo 'export const value = 2;' > value.js");
  const run = start(box, box.ticket("T-1"));
  assert.equal(run.state, "needs_person");
  const steps = await finished(box, run.id);
  assert.deepEqual(steps.map((s) => `${s.step}:${s.status}`),
    ["setup:succeeded", "baseline:succeeded", "implement:succeeded", "verify:failed", "repair:succeeded", "verify:failed", "repair:succeeded", "verify:failed"]);
  const verify = steps.at(-1)!.output;
  assert.deepEqual(verify.failures, ["test"]);
  assert.deepEqual(verify.failingTests.map((t: any) => [t.gate, t.test]), [["test", "test > the value is one"]]);
  assert.match(verify.failingTests[0].message, /1|2/);
  assert.deepEqual(verify.preexistingTests, [{ gate: "test", test: "test > an old failure" }]);
  assert.match(run.out, /failing test test: test > the value is one/);
});

test("an unchanged old failure is not charged, and the tests still say so", async () => {
  const box = sandbox();
  tested(box, REPORTED);
  box.scripts("echo 'Titles are trimmed.' >> CHANGES.md");
  const run = start(box, box.ticket("T-2"));
  assert.equal(run.state, "delivered");
  const verify = (await finished(box, run.id)).at(-1)!.output;
  assert.deepEqual([verify.passed, verify.failures, verify.preexisting], [true, [], ["test"]]);
  assert.deepEqual(verify.unchecked, []);
});

test("a gate with no report that failed at baseline is still excused, but it is named for the plan and the change request", async () => {
  const box = sandbox();
  tested(box, '{ name: "legacy", run: "false" }');
  box.scripts("echo x >> CHANGES.md");
  const run = start(box, box.ticket("T-3"));
  assert.equal(run.state, "delivered");
  const steps = await finished(box, run.id);
  assert.deepEqual(steps[1]!.output.unchecked, ["legacy"]);
  assert.deepEqual([steps.at(-1)!.output.preexisting, steps.at(-1)!.output.unchecked], [["legacy"], ["legacy"]]);
});

test("a gate that fails and then passes on the same tree is unstable: no fix round, and replay executes nothing", async () => {
  const box = sandbox();
  // The second run of the gate fails; the first and the third pass.
  tested(box, `{ name: "flaky", run: "n=$(cat .git/n 2>/dev/null || echo 0); echo $((n+1)) > .git/n; [ $((n+1)) -ne 2 ]" }`);
  box.scripts("echo x >> CHANGES.md");
  const run = start(box, box.ticket("T-4"));
  assert.equal(run.state, "delivered");
  const steps = await finished(box, run.id);
  assert.deepEqual(steps.map((s) => s.step), ["setup", "baseline", "implement", "verify"]);
  assert.deepEqual(steps.at(-1)!.output.unstable, [{ gate: "flaky", tests: [UNNAMED] }]);
  assert.equal(steps.at(-1)!.output.results[0].reran, true);
  const measured = await journal(box, (store) => stats(store, ["workflow"], { run: run.id }));
  assert.equal(measured.runs[0]!.measures.unstableGates, 1);
  assert.equal(measured.runs[0]!.measures.fixRounds, 0);
  assert.match(box.cli(["replay", run.id]).out, /the same, 4 step executions, none executed/);
});

test("a report path that leaves the working tree is refused by the validator", () => {
  const box = sandbox();
  tested(box, '{ name: "t", run: "true", report: { format: "junit", path: "../x.xml" } }');
  const result = box.cli(["run", "--project", "tested", "--ticket", box.ticket("T-5")]);
  assert.notEqual(result.code, 0);
  assert.match(result.err + result.out, /report path that is not a relative path inside the working tree/);
});
