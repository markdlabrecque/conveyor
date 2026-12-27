// Intent: the standard workflow's done-when - a ticket file against the sample
// repository becomes a branch in the bare repository with passing gates and the
// merge request text; a ticket whose tests cannot pass ends as needs_person after
// 2 rounds with the failures attached; a failure already on the base commit is
// not charged to the run; replaying calls no model - and the plan's answer on
// human gates, that a person approves the plan first (on careful-development; auto-approve.test.ts in kernel covers the default). The factory, the gates, git
// and the forge are the real ones; only the model is played, in the run's own
// directory. Containers have their journey beside this file.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { Engine, loadDefinitions, replay, SqliteJournal, type Ticket } from "@conveyor/kernel";
import { LocalForge, TicketDeliverer } from "@conveyor/trackers";
import { BROKEN, box, commitAll, FIXED, git, playedModel, ticket, write, type Play } from "./support.ts";

// The gates' own `node --test` must fail like one, also while Conveyor's tests run
// it. Removed once this file reports to the runner, which reads it on the way in.
before(() => void delete process.env.NODE_TEST_CONTEXT);

async function start(play: Play, options: { box?: ReturnType<typeof box>; ticket?: Ticket } = {}) {
  const made = options.box ?? box();
  const model = playedModel(play);
  const engine = new Engine({
    store: new SqliteJournal(join(made.data, "journal.sqlite")),
    dataDir: made.data,
    backends: { agent: model.backend, deliver: new TicketDeliverer((p) => new LocalForge(join(made.factory, p.tracker!.path as string))) },
  });
  const loaded = await loadDefinitions(made.factory);
  const runId = await engine.createRun({
    // careful-development, which always waits for a person at approve: these runs answer the gates themselves.
    loaded, root: made.factory, project: "sample", ticket: options.ticket ?? ticket("slug-spaces"), workflow: "careful-development",
  });
  const state = await engine.drive(runId);
  const events = () => engine.store.events(runId);
  const approve = async (choice = "approve", comment = "") => {
    await engine.answerGate(runId, "approve", choice, comment);
    return engine.drive(runId);
  };
  const answer = async (step: string, choice: string, comment = "") => {
    await engine.answerGate(runId, step, choice, comment);
    return engine.drive(runId);
  };
  return { box: made, engine, runId, state, approve, answer, events, calls: model.calls };
}

const BRANCH = "conveyor/sa-1-slugs-keep-extra-spaces-as-dashes";
const finished = async (run: Awaited<ReturnType<typeof start>>) =>
  (await run.events()).filter((e) => e.type === "step.finished" && e.payload.final);

test("a ticket waits for its plan to be approved, then becomes a branch and a merge request", async () => {
  const run = await start({});
  assert.equal(run.state, "waiting");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner"], "nothing is implemented before the approval");
  const [gate] = await run.engine.store.gates(run.runId);
  assert.match(gate!.question, /Approve the plan for SA-1[\s\S]*Trim the title and join words with one dash\./);

  assert.equal(await run.approve(), "delivered");
  const forge = run.box.forge;
  assert.equal(git(forge, "show", `${BRANCH}:src/slug.js`), FIXED.trim());
  assert.equal(git(forge, "rev-list", "--count", `main..${BRANCH}`), "1");
  assert.equal(git(forge, "log", "-1", "--format=%an|%s", BRANCH), "Conveyor|Slugs keep extra spaces as dashes");

  const text = readFileSync(join(forge, "change-requests", `${BRANCH.replace("/", "--")}.md`), "utf8");
  const [summary, forAgents] = text.split("<details><summary>For agents</summary>");
  assert.match(summary!, /# Slugs keep extra spaces as dashes\n\nSlugs no longer keep extra spaces\.\n\n- Ticket: SA-1\n- Gates passed: test, style\n/);
  for (const part of [`Run: ${run.runId}`, "Trim the title and join words", "- Change slug()", "| verify | test | 0 |", "| baseline | style | 0 |", "- Reads well.", "</details>"]) {
    assert.ok(forAgents!.includes(part), `the collapsed part has no "${part}"`);
  }
  // The reviewer is given the diff from the base commit, and nothing of the plan or the implementer's words.
  const review = run.calls.find((c) => c.agent === "reviewer")!;
  assert.match(review.input.inputs.diff, /\+ {2}return title\.toLowerCase\(\)\.trim\(\)/);
  assert.deepEqual(Object.keys(review.input.inputs).sort(), ["diff", "rework.made_up"]);

  const events = await run.events();
  const order = events.flatMap((e) => (e.type === "stage.finished" ? [e.payload.stage] : e.type === "step.finished" ? [e.step] : []));
  assert.deepEqual(order, [
    "snapshot", "provision", "setup", "baseline", "plan", "teardown",
    "provision", "setup", "approve", "implement", "verify", "review", "update", "deliver", "teardown",
  ]);

  const calls = run.calls.length;
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, calls, "replay called the model");
});

test("a ticket whose tests cannot pass needs a person after two fix rounds, with the failures attached", async () => {
  const run = await start({ writes: [BROKEN] }, { ticket: ticket("impossible") });
  assert.equal(await run.approve(), "needs_person");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "fixer", "fixer"]);
  assert.match((await run.engine.store.run(run.runId))!.reason!, /"verify" still fails after 2 rounds/);
  const end = (await run.events()).findLast((e) => e.type === "run.finished")!;
  assert.equal(end.payload.stopped.step, "verify");
  assert.deepEqual(end.payload.stopped.output.failures, ["test"]);
  assert.match(end.payload.stopped.output.results[0].output, /Release Notes/);
  // The fixer is told which check failed and how.
  assert.match(JSON.stringify(run.calls[2]!.input.inputs.verify), /"failures":\["test"\]/);
  assert.equal(git(run.box.forge, "branch", "--list", "conveyor/*"), "", "nothing was delivered");
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, 4, "replay called the model");
});

test("a gate that already fails on the base commit is not charged to the run", async () => {
  const made = box();
  write(made.repo, { "src/old.js": "export const old = 1;   \n" });
  commitAll(made.repo, "chore: add a file with trailing spaces");
  const run = await start({}, { box: made });
  assert.equal(await run.approve(), "delivered");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "reviewer"], "no fix round was spent");
  const verify = (await finished(run)).find((e) => e.step === "verify")!;
  assert.deepEqual([verify.payload.output.passed, verify.payload.output.preexisting], [true, ["style"]]);
  const text = readFileSync(join(made.forge, "change-requests", `${BRANCH.replace("/", "--")}.md`), "utf8");
  assert.match(text, /- Gates passed: test\n- Already failing before this change: style\n/);
});

test("a blocking review finding gets one fix round, and the gates run again", async () => {
  const run = await start({ blocking: [["src/slug.js: tabs are not handled"]] });
  assert.equal(await run.approve(), "delivered");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "reviewer", "fixer", "reviewer"]);
  assert.deepEqual(run.calls[3]!.input.inputs.review, { blocking: ["src/slug.js: tabs are not handled"], notes: ["Reads well."], made_up: [] });
  assert.deepEqual((await finished(run)).map((e) => e.step).slice(-5), ["rework", "recheck", "review", "update", "deliver"]);
  // Intent: the reviewer sends every real fault to the one fix round, so it is told which look is the last one, where
  // a block stops the run. Only the fix round's list of made-up data tells it: nothing of the fixer's words.
  const [first, last] = run.calls.filter((c) => c.agent === "reviewer");
  assert.equal(first!.input.inputs["rework.made_up"], null);
  assert.deepEqual(last!.input.inputs["rework.made_up"], []);
  assert.deepEqual(Object.keys(last!.input.inputs).sort(), ["diff", "rework.made_up"]);
});

// Intent: no agent may leave made-up data unsaid, whichever step wrote it (two Fleet tickets got hand-written "real answers").
test("made-up data that only a fixer lists reaches the merge request", async () => {
  const made = { file: "test/captures/akismet.json", stands_for: "wordpress.org's answer about Akismet", capture: "GET https://api.wordpress.org/plugins/info/1.2/" };
  const run = await start({ blocking: [["test/captures/akismet.json: calls made-up data real"]], madeUp: { fixer: [made] } });
  assert.equal(await run.approve(), "delivered");
  const text = readFileSync(join(run.box.forge, "change-requests", `${BRANCH.replace("/", "--")}.md`), "utf8");
  assert.match(text.split("<details>")[0]!, /\*\*Made-up data, not real: a real capture is still needed\*\*\n\n- `test\/captures\/akismet\.json` stands in for wordpress\.org's answer about Akismet\n/);
});

test("an agent that writes or reviews and does not say whether data is made up has no valid result", async () => {
  const { definitions } = await loadDefinitions(box().factory);
  const asked = Object.values(definitions.workflows).flatMap((flow) => Object.entries(flow.steps).flatMap(([id, step]) =>
    step.kind === "agent" && ["implementer", "fixer", "reviser", "reviewer"].includes(step.agent.name) ? [[`${flow.id}: ${id}`, (step.out!.required as string[]).includes("made_up")] as const] : []));
  assert.ok(asked.length >= 4);
  assert.deepEqual(asked.filter(([, required]) => !required), []);
});

test("a finding that stays after its fix round needs a person", async () => {
  const run = await start({ blocking: [["src/slug.js: wrong"], ["src/slug.js: still wrong"]] });
  assert.equal(await run.approve(), "needs_person");
  const end = (await run.events()).findLast((e) => e.type === "run.finished")!;
  assert.deepEqual(end.payload.stopped.output.blocking, ["src/slug.js: still wrong"]);
});

test("a plan's question waits for an answer and goes on; the first answer wins", async () => {
  const run = await start({ needsInput: "Dash or underscore?" });
  assert.equal(run.state, "waiting");
  const [gate] = await run.engine.store.gates(run.runId);
  assert.deepEqual([gate!.step, gate!.choices], ["clarify", ["answer"]]);
  assert.match(gate!.question, /Dash or underscore\?/);
  await run.engine.answerGate(run.runId, "clarify", "answer", "Dash.");
  await assert.rejects(run.engine.answerGate(run.runId, "clarify", "answer", "Underscore."), /is not waiting at "clarify"/);
  assert.equal(await run.engine.drive(run.runId), "waiting", "the answered plan still waits for approval");
  assert.match(run.calls.at(-1)!.input.inputs.clarify.comment, /^Dash\.$/);
  assert.equal(await run.approve(), "delivered");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "refiner", "implementer", "reviewer"]);
  // Later steps read the plan the answer led to.
  assert.match(run.calls[2]!.input.inputs.plan.summary, /given: Dash\./);
});

test("a rejected plan is made again from the reason, twice at most, then needs a person", async () => {
  const run = await start({});
  await run.engine.answerGate(run.runId, "approve", "reject", "Also cover tabs.");
  assert.equal(await run.engine.drive(run.runId), "waiting");
  assert.match(run.calls.at(-1)!.input.inputs.approve.comment, /^Also cover tabs\.$/);
  const gates = await run.engine.store.gates(run.runId);
  assert.match(gates.at(-1)!.question, /given: Also cover tabs\./, "the second gate shows the new plan");
  assert.equal(await run.approve(), "delivered");
  assert.match(run.calls.find((c) => c.agent === "implementer")!.input.inputs.plan.summary, /given: Also cover tabs\./);
  const calls = run.calls.length;
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, calls, "replay called the model");

  const stubborn = await start({});
  await stubborn.engine.answerGate(stubborn.runId, "approve", "reject", "No.");
  await stubborn.engine.drive(stubborn.runId);
  await stubborn.engine.answerGate(stubborn.runId, "approve", "reject", "Still no.");
  await stubborn.engine.drive(stubborn.runId);
  assert.equal(await stubborn.approve("reject"), "needs_person");
  assert.deepEqual(stubborn.calls.map((c) => c.agent), ["planner", "replanner", "replanner"]);
  assert.match((await stubborn.engine.store.run(stubborn.runId))!.reason!, /"approve" still fails after 2 rounds/);
  assert.deepEqual((await replay(stubborn.engine, stubborn.runId)).difference, null);
});

test("a plan nobody answers in time ends as needs_person, not as another plan", async () => {
  const run = await start({});
  const gate = (await run.engine.store.gates(run.runId))[0]!;
  // Past the gate's expiry, as the engine reads it.
  const now = Date.now;
  Date.now = () => gate.expiresAt + 1;
  try {
    assert.equal(await run.engine.drive(run.runId), "needs_person");
  } finally {
    Date.now = now;
  }
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner"]);
});

test("a branch another run delivered is left as it is, and a repository that is no forge is refused first", async () => {
  const made = box();
  const first = await start({}, { box: made });
  await first.approve();
  const head = git(made.forge, "rev-parse", BRANCH);
  const second = await start({}, { box: made });
  assert.equal(await second.approve(), "failed");
  assert.match((await finished(second)).at(-1)!.payload.error, /already has a change request from another run/);
  assert.equal(git(made.forge, "rev-parse", BRANCH), head);

  write(made.factory, { "factory/projects/sample.ts": readFileSync(join(made.factory, "factory/projects/sample.ts"), "utf8").replace("forge.git", "nowhere.git") });
  commitAll(made.factory, "chore: point at no forge");
  await assert.rejects(start({}, { box: made }), /nowhere\.git is not a bare git repository/);
  assert.equal(existsSync(join(made.factory, ".conveyor/example/nowhere.git")), false);
});

// Intent: the change rules' done-when - an edit to a CI file is blocked, fixed and delivered; one that stays
// ends needs_person with the rule named; a planted fake key never leaves the computer and is not printed;
// a person's plan approval alone allows a protected path; replay calls no model.
const CI = "name: ci\non: push\njobs: {}\n";
const FAKE_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const text = async (run: Awaited<ReturnType<typeof start>>) =>
  JSON.stringify(await run.events()) + JSON.stringify(run.calls) + git(run.box.forge, "log", "--all", "-p");

test("an edit to a CI file is blocked, sent to the fixer with the file and the reason, and delivered once undone", async () => {
  const run = await start({ alsoWrites: [{ ".github/workflows/ci.yml": CI }, { ".github/workflows/ci.yml": null }] });
  // A protected file the plan did not list asks a person, and spends no fix round; a no leaves it to the fixer.
  assert.equal(await run.approve(), "waiting");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer"]);
  assert.equal(await run.answer("protect", "reject"), "delivered");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "fixer", "reviewer"]);
  const [first] = (await finished(run)).filter((e) => e.step === "verify");
  assert.deepEqual(first!.payload.output.failures, ["rule:protected-path"]);
  assert.deepEqual(first!.payload.output.rules.findings, [
    { rule: "protected-path", mode: "block", path: ".github/workflows/ci.yml", reason: "protected path" },
  ]);
  assert.match(JSON.stringify(run.calls[2]!.input.inputs.verify), /\.github\/workflows\/ci\.yml.*protected path/);
  assert.equal(git(run.box.forge, "ls-tree", "-r", "--name-only", BRANCH).includes(".github"), false);
  const calls = run.calls.length;
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, calls, "replay called the model");
});

test("a CI edit that stays ends as needs_person with the rule named, and nothing is delivered", async () => {
  const edit = { ".github/workflows/ci.yml": CI };
  const run = await start({ alsoWrites: [edit, edit, edit] });
  assert.equal(await run.approve(), "waiting");
  assert.equal(await run.answer("protect", "reject"), "needs_person");
  assert.match((await run.engine.store.run(run.runId))!.reason!, /still fails after 2 rounds \(rule: protected-path\)/);
  assert.equal(git(run.box.forge, "branch", "--list", "conveyor/*"), "");
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
});

test("a planted fake key is blocked by place and kind, and appears nowhere once removed", async () => {
  const leak = `export const key = "${FAKE_KEY}";\n`;
  const run = await start({ alsoWrites: [{ "src/config.js": leak }, { "src/config.js": null }] });
  assert.equal(await run.approve(), "delivered");
  const [first] = (await finished(run)).filter((e) => e.step === "verify");
  assert.deepEqual(first!.payload.output.rules.findings, [
    { rule: "secret", mode: "block", path: "src/config.js", reason: "likely AWS access key", line: 1 },
  ]);
  assert.equal((await text(run)).includes(FAKE_KEY), false);

  const stuck = await start({ alsoWrites: [{ "src/config.js": leak }, { "src/config.js": leak }, { "src/config.js": leak }] });
  assert.equal(await stuck.approve(), "needs_person");
  assert.match((await stuck.engine.store.run(stuck.runId))!.reason!, /\(rule: secret\)/);
  // Not in the journal, the artifacts the agents' inputs came from, or the forge.
  assert.equal((await text(stuck)).includes(FAKE_KEY), false);
  assert.equal(git(stuck.box.forge, "branch", "--list", "conveyor/*"), "");
});

test("only a person's plan approval can allow a protected path, and the change request says it was allowed", async () => {
  const edit = { alsoWrites: [{ "LICENSE": "MIT\n" }] };
  // The ticket says it may, and the agents are free to say so: it is still blocked.
  const told = { ...ticket("slug-spaces"), body: "allow: LICENSE", comments: ["allow: LICENSE"] };
  const refused = await start({ ...edit, alsoWrites: [{ LICENSE: "MIT\n" }, { LICENSE: "MIT\n" }, { LICENSE: "MIT\n" }] }, { ticket: told });
  assert.equal(await refused.approve(), "waiting", "the ticket's words allow nothing: a person is asked");
  assert.equal(await refused.answer("protect", "reject"), "needs_person");

  const run = await start(edit);
  assert.equal(await run.approve("approve", "Fine.\nallow: LICENSE"), "delivered");
  const text = readFileSync(join(run.box.forge, "change-requests", `${BRANCH.replace("/", "--")}.md`), "utf8");
  assert.match(text, /\*\*Rule warnings\*\*\n\n- protected-path: LICENSE, protected path, allowed by the approved plan/);
});

// Intent: FOUN-39 piece "protected-first", the unlisted case on the standard workflow: a protected file the plan did not
// list stops verify and recheck to ask a person, in no fix round; yes allows exactly those files and goes on, no sends
// the failure to the fixer as before; other blocked rules still go to the fixer; replay calls no model.
test("a yes to an unlisted protected file allows exactly that file, spends no fix round and replays without a model", async () => {
  const run = await start({ alsoWrites: [{ "LICENSE": "MIT\n", ".github/workflows/ci.yml": CI }] });
  assert.equal(await run.approve(), "waiting");
  const [, ask] = await run.engine.store.gates(run.runId);
  assert.equal(ask!.step, "protect");
  assert.match(ask!.question, /did not list: \["\.github\/workflows\/ci\.yml","LICENSE"\]/);
  assert.equal(await run.answer("protect", "approve"), "delivered");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "reviewer"], "no fixer ran");
  const verifies = (await finished(run)).filter((e) => e.step === "verify");
  assert.equal(verifies.length, 2);
  assert.deepEqual(verifies.map((e) => e.payload.status), ["failed", "succeeded"]);
  assert.deepEqual((verifies[0]!.payload.output as any).askProtected, [".github/workflows/ci.yml", "LICENSE"]);
  const calls = run.calls.length;
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
  assert.equal(run.calls.length, calls, "replay called the model");
});

test("after a review's fix, a protected file asks too: yes goes on, no needs a person", async () => {
  const play: Play = { alsoWrites: [{}, { LICENSE: "MIT\n" }], blocking: [["Handle one more case."]] };
  const yes = await start(play);
  assert.equal(await yes.approve(), "waiting");
  assert.deepEqual((await yes.engine.store.gates(yes.runId)).filter((g) => g.answeredAt === null).map((g) => g.step), ["protectCheck"]);
  assert.equal(await yes.answer("protectCheck", "approve"), "delivered");
  assert.deepEqual(yes.calls.map((c) => c.agent), ["planner", "implementer", "reviewer", "fixer", "reviewer"]);
  const no = await start(play);
  assert.equal(await no.approve(), "waiting");
  assert.equal(await no.answer("protectCheck", "reject"), "needs_person");
  assert.match((await no.engine.store.run(no.runId))!.reason!, /\(rule: protected-path\)/);
});

test("a protected file beside a failing test goes to the fixer first, and asks once only it is left", async () => {
  const run = await start({ writes: [BROKEN, FIXED], alsoWrites: [{ LICENSE: "MIT\n" }] });
  assert.equal(await run.approve(), "waiting");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "fixer"]);
  assert.equal(await run.answer("protect", "approve"), "delivered");
});

// Intent: "A Conveyor run keeps within its change-size limit without dropping ticket items, or stops early and says the
// ticket is too big." The numbers are those of the Seymour run that paid for a whole change and found out at its gates.
const PAID = { files: 25, lines: 1391, why: "Upload, paste and drop each need a test. Split off paste and drop." };
const SAID = "too big for one change: about 1391 lines in 25 files, and one change may hold 1000 lines in 30 files. Upload, paste and drop each need a test. Split off paste and drop.";

test("a ticket the planner finds too big for the limit it was told stops before a person is asked or anything is built", async () => {
  const run = await start({ planTooBig: PAID });
  assert.equal(run.state, "needs_person");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner"]);
  assert.deepEqual(run.calls[0]!.input.changeLimits, { maxFiles: 30, maxLines: 1000 });
  assert.equal((await run.engine.store.run(run.runId))!.reason, `stopped at "plan": ${SAID}`);
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
});

test("a change over the limit that cannot be made smaller whole stops at the fixer, with no further round or review", async () => {
  const run = await start({ alsoWrites: [{ "src/media.js": "export {};\n".repeat(1391) }], tooBig: [undefined, PAID] });
  assert.equal(await run.approve(), "needs_person");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner", "implementer", "fixer"]);
  assert.deepEqual(run.calls.slice(1).map((c) => c.input.changeLimits), [{ maxFiles: 30, maxLines: 1000 }, { maxFiles: 30, maxLines: 1000 }]);
  assert.match((await run.engine.store.run(run.runId))!.reason!, /^stopped at "fix": too big for one change: about 1391 lines in 25 files/);
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
});

test("an agent's word that a ticket is too big stops nothing when its own numbers are within the limit", async () => {
  const run = await start({ planTooBig: { ...PAID, lines: 995 } });
  assert.equal(await run.approve(), "delivered");
  assert.equal("changeLimits" in run.calls.find((c) => c.agent === "reviewer")!.input, false, "a reviewer cannot say so, and is not told");
});

// Intent: "A Conveyor run whose plan names a package its offline run cannot install stops at planning and says which
// packages are missing", where Seymour #107 went on to build and paid for turns that changed nothing.
const FONTS = ["@fontsource/instrument-sans", "@fontsource/instrument-serif"];

test("a plan that names packages no lockfile holds stops at the plan, naming them, before a person is asked", async () => {
  const run = await start({ planMissing: FONTS });
  assert.equal(run.state, "needs_person");
  assert.deepEqual(run.calls.map((c) => c.agent), ["planner"]);
  assert.equal((await run.engine.store.run(run.runId))!.reason,
    'stopped at "plan": needs packages the run cannot install: @fontsource/instrument-sans, @fontsource/instrument-serif');
  assert.deepEqual((await replay(run.engine, run.runId)).difference, null);
});

test("a project that only warns of a large change gives no limit and is not stopped by one", async () => {
  const made = box();
  const file = join(made.factory, "factory/projects/sample.ts");
  write(made.factory, { "factory/projects/sample.ts": readFileSync(file, "utf8").replace("  workflow:", '  rules: { modes: { "change-size": "warn" } },\n  workflow:') });
  commitAll(made.factory, "chore: warn of large changes");
  const run = await start({ planTooBig: PAID }, { box: made });
  assert.equal(await run.approve(), "delivered");
  assert.equal("changeLimits" in run.calls[0]!.input, false);
});
