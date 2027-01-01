// Intent: CNV-191. A GitHub project that lets Conveyor merge, and whose branch requires checks, gets GitHub's auto-merge on
// its delivered pull request instead of a merge; GitHub merging it later is settled like any merge (labels, the issue
// closed, waiting tickets released). A revision or a catch-up turns auto-merge off before it works, and its delivery turns
// it on again. A refusal leaves the pull request open with GitHub's reason, and the delivery stands. The factory, the
// engine, git and the gates are real; GitHub and the model are played, and GitHub's refusals are hand-written.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { LINKS_RUN, type Event } from "@conveyor/kernel";
import { played } from "./harness.ts";
import { git, type Play } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const SETTINGS = `branch: "develop", merge: { enabled: true }, tracking: { closeOnMerge: true, labels: { merge: { add: ["stage::ready-to-release"] } } },`;
const QUEUED = "will merge into develop when its required checks pass";

/** A run of PLT-7 taken through its approval to a delivered pull request into develop, which GitHub calls blocked. */
async function delivered(play: Play = {}, refuse?: string) {
  const t = await played("github", play, ["alice"], undefined, SETTINGS, undefined, {
    project: { id: "pilot", prefix: "PLT" }, repo: (made) => git(made.repo, "branch", "develop"),
  });
  t.hosted.state.mergeableState = "blocked";
  if (refuse) t.hosted.state.refuseAutoMerge = refuse;
  const run = t.start();
  await run.tick();
  t.say("alice", `/convey approve ${t.plan()}`);
  await run.tick();
  return { t, run };
}

const deliveries = (events: Event[]) =>
  events.filter((e) => e.type === "step.finished" && e.payload.kind === "deliver" && e.payload.status === "succeeded").map((e) => e.payload.output.merged);

test("a blocked pull request is queued, not merged; GitHub's merge later is settled like any merge", async () => {
  const { t, run } = await delivered();
  t.hosted.issue(8, "Dates show the wrong year", "Show the right year.", []);
  await run.link("PLT-8", ["PLT-7"]);
  const [first] = await run.runs();
  assert.equal(first!.state, "delivered");
  const pull = t.hosted.pulls[0];
  assert.equal(pull.base, "develop");
  assert.equal(pull.merged, false);
  assert.equal(pull.state, "open");
  assert.deepEqual(pull.autoMerge, { method: "SQUASH", head: t.head() });
  assert.deepEqual(deliveries(await run.events()), [QUEUED]);
  assert.ok(t.labels().includes("conveyor:review"), `labelled ${t.labels()}`);
  assert.equal(t.issue.state, "open");

  await run.tick();
  assert.deepEqual((await run.events()).filter((e) => e.type === "change.outcome"), [], "a queued merge is not a merge");
  assert.ok(t.labels().includes("conveyor:review"));

  t.pullInto("develop", t.branch);
  t.finish("merged");
  await run.tick();
  const outcomes = (await run.engine.store.events(first!.runId)).filter((e) => e.type === "change.outcome");
  assert.deepEqual(outcomes.map((e) => e.payload.state), ["merged"]);
  assert.deepEqual(t.labels(), ["stage::ready-to-release"]);
  assert.equal(t.issue.state, "closed");
  const done = (await run.engine.store.events(LINKS_RUN)).filter((e) => e.type === "link.done").map((e) => [e.payload.blocked.ticket, e.payload.blocker.ticket, e.payload.how]);
  assert.deepEqual(done, [["PLT-8", "PLT-7", "merged"]]);
});

test("a revision turns auto-merge off while it works, and its delivery turns it on again at the new head", async () => {
  const seen: unknown[] = [];
  let hosted: any;
  const { t, run } = await delivered({ before: (agent) => void (agent === "reviser" && seen.push(hosted.pulls[0].autoMerge)) });
  hosted = t.hosted;
  const old = t.head();
  assert.deepEqual(t.hosted.pulls[0].autoMerge, { method: "SQUASH", head: old });
  t.say("alice", "/convey revise Treat underscores as separators too.");
  await run.tick();
  const revision = (await run.runs()).find((r) => r.workflow.startsWith("revise"))!;
  assert.equal(revision.state, "delivered");
  assert.deepEqual(seen, [null], "off while the reviser worked");
  assert.notEqual(t.head(), old);
  assert.deepEqual(t.hosted.pulls[0].autoMerge, { method: "SQUASH", head: t.head() });
  assert.deepEqual(t.hosted.mutations, ["enable 100", "disable 100", "enable 100"]);
  assert.deepEqual(deliveries(await run.engine.store.events(revision.runId)), [QUEUED]);
});

test("a catch-up with develop turns auto-merge off before it pushes, and on again at the merge", async () => {
  const { t, run } = await delivered();
  const old = t.head();
  t.pushAs("develop", { "NOTES.md": "Pat's note.\n" }, "docs: add a note");
  await run.tick();
  const catchUp = (await run.runs()).find((r) => r.workflow === "revise-catch-up")!;
  assert.equal(catchUp.state, "delivered");
  assert.notEqual(t.head(), old);
  assert.deepEqual(t.hosted.mutations, ["enable 100", "disable 100", "enable 100"]);
  assert.deepEqual(t.hosted.pulls[0].autoMerge, { method: "SQUASH", head: t.head() });
  assert.equal(t.hosted.pulls[0].merged, false);
});

test("a refused auto-merge leaves the pull request open with GitHub's reason, and the run is delivered", async () => {
  const { t, run } = await delivered({}, "Auto merge is not allowed for this repository");
  assert.equal((await run.runs())[0]!.state, "delivered");
  const pull = t.hosted.pulls[0];
  assert.equal(pull.state, "open");
  assert.equal(pull.merged, false);
  assert.equal(pull.autoMerge ?? null, null);
  assert.deepEqual(deliveries(await run.events()), ["left open: GitHub did not turn on auto-merge: Auto merge is not allowed for this repository"]);
});
