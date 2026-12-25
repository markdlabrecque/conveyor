// Intent: the task "grow packages/trackers/test/fixtures/reviews into a labelled reviewer set ... label each diff's faults
// in two passes ... drop diffs where the passes disagree ... a scorer that reports recall per fault kind and overall, false
// alarms on clean diffs, cost and time per review, and whether each blocking finding names the file and the fix ... reusing
// the reviewer prompt as review.journey.ts renders it ... results saved keyed by definitions commit and model so it can be
// replayed on demand". The ticket, diff and blocking findings come from a real recorded review (fleet-77); the factory, git,
// the definitions loader, the command line and the files are real. Only the `claude` command is played, by a script that
// records what it was asked and answers from a file.
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadDefinitions, StepError } from "@conveyor/kernel";
import {
  askReviewer, catches, loadReviewSet, reviewSetDir, namesFile, namesFix, pendingReviews, formatScores, renderReview, reviewStep, runReviewBench, saturation, savedReviews, scoreModel,
  type Label, type ReviewItem,
} from "@conveyor/bench";
import { commitAll, git } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));
const recorded = JSON.parse(readFileSync(join(ROOT, "packages/trackers/test/fixtures/reviews/fleet-77.json"), "utf8"));

const DEBIAN: Label = { file: "crates/fleet/src/cves/debian.rs", kind: "bug", severity: "blocking", match: ["running image|built_by"] };
const CVES_TEST: Label = { file: "crates/fleet/tests/cves.rs", kind: "empty-test", severity: "blocking" };

const item = (id: string, over: Partial<ReviewItem> & { a?: Label[]; b?: Label[] } = {}): ReviewItem => ({
  id, origin: "revised", source: "recorded review", ticket: recorded.ticket, diff: recorded.diff, system: recorded.system, reworkMadeUp: null,
  passes: { a: over.a ?? [DEBIAN, CVES_TEST], b: over.b ?? [CVES_TEST, DEBIAN] }, ...over,
});

const clean = (id: string): ReviewItem => item(id, { origin: "clean", a: [], b: [] });

function setFolder(items: ReviewItem[]): string {
  const dir = scratch("review-set");
  for (const i of items) writeFileSync(join(dir, `${i.id}.json`), JSON.stringify(i));
  return dir;
}

test("diffs the two labelling passes disagree on are dropped, in any order of the faults the passes list", () => {
  const dir = setFolder([
    item("agreed"),
    item("other-kind", { b: [DEBIAN, { ...CVES_TEST, kind: "bug" }] }),
    item("other-severity", { b: [DEBIAN, { ...CVES_TEST, severity: "minor" }] }),
    item("one-extra", { b: [DEBIAN] }),
  ]);
  const set = loadReviewSet(dir);
  assert.deepEqual(set.items.map((i) => i.id), ["agreed"]);
  assert.deepEqual(set.dropped, [
    { id: "one-extra", why: "only pass a: crates/fleet/tests/cves.rs / empty-test / blocking" },
    { id: "other-kind", why: "only pass a: crates/fleet/tests/cves.rs / empty-test / blocking; only pass b: crates/fleet/tests/cves.rs / bug / blocking" },
    { id: "other-severity", why: "only pass a: crates/fleet/tests/cves.rs / empty-test / blocking; only pass b: crates/fleet/tests/cves.rs / empty-test / minor" },
  ]);
});

test("a labelled item with a kind or severity outside the lists is refused when the set loads", () => {
  const dir = setFolder([item("odd", { a: [{ ...DEBIAN, kind: "style" as never }], b: [{ ...DEBIAN, kind: "style" as never }] })]);
  assert.throws(() => loadReviewSet(dir), /kind "style" is none of/);
});

test("a finding catches a fault by naming its file, and by its words when the label gives them", () => {
  const [request, other, built] = recorded.recorded.blocking as string[];
  assert.ok(catches(built!, DEBIAN), "the finding on debian.rs names the running image");
  assert.ok(!catches(other!, DEBIAN), "a finding on another file is not credited");
  assert.ok(catches(request!, CVES_TEST), "the file name alone is enough when the label gives no words");
  assert.ok(catches(built!, { file: "debian.rs" }), "the file's own name counts as naming it");
  assert.ok(!catches(built!, { ...DEBIAN, match: ["no such words"] }));
});

test("a recorded blocking finding names the file and the fix; a bare worry does not", () => {
  const files = ["crates/fleet/src/cves/debian.rs", "crates/fleet/tests/cves.rs"];
  const [request] = recorded.recorded.blocking as string[];
  assert.ok(namesFile(request!, files) && namesFix(request!), "Restore the original check ... in crates/fleet/tests/cves.rs");
  assert.equal(namesFile("The new test looks weak.", files), false);
  assert.equal(namesFix("The new test looks weak."), false);
});

test("recall per kind and overall, false alarms, cost, time and finding quality come out of the saved reviews", () => {
  const items = loadReviewSet(setFolder([item("revised-1"), clean("clean-1")])).items;
  const [request, other, built] = recorded.recorded.blocking as string[];
  const trial = (id: string, n: number, blocking: string[], costUsd: number, durationMs: number) =>
    ({ item: id, itemHash: items.find((i) => i.id === id)!.hash, model: "m", definitions: "c", trial: n, blocking, notes: [], costUsd, durationMs, at: "" });
  const score = scoreModel("m", items, [
    trial("revised-1", 1, [built!, request!], 0.30, 20_000), // catches both faults
    trial("revised-1", 2, [other!], 0.10, 10_000), // names a third file: catches neither
    trial("clean-1", 1, [], 0.05, 6_000),
    trial("clean-1", 2, [built!], 0.05, 4_000), // blocks a clean diff
    { ...trial("clean-1", 3, [], 9, 9), model: "other" },
  ]);
  assert.deepEqual(score.recall.overall, { caught: 2, total: 4 });
  assert.deepEqual(score.recall.byKind.bug, { caught: 1, total: 2 });
  assert.deepEqual(score.recall.byKind["empty-test"], { caught: 1, total: 2 });
  assert.deepEqual(score.recall.byOrigin.revised, { caught: 2, total: 4 });
  assert.deepEqual(score.falseAlarms, { caught: 1, total: 2 });
  assert.equal(score.reviews, 4);
  assert.ok(Math.abs(score.costUsdPerReview! - 0.125) < 1e-9);
  assert.ok(Math.abs(score.secondsPerReview! - 10) < 1e-9);
  assert.equal(score.findings.blocking, 4);
  assert.deepEqual(score.faults.map((f) => [f.fault, f.caught, f.reviews]), [["revised-1#1", 1, 2], ["revised-1#2", 1, 2]]);
});

test("a fault every model caught in every review is counted as saturated, one any model missed once is not", () => {
  const items = loadReviewSet(setFolder([item("revised-1")])).items;
  const [request, , built] = recorded.recorded.blocking as string[];
  const hash = items[0]!.hash;
  const trial = (model: string, n: number, blocking: string[]) =>
    ({ item: "revised-1", itemHash: hash, model, definitions: "c", trial: n, blocking, notes: [], costUsd: 0, durationMs: 0, at: "" });
  // both models catch fault #1 (the Debian finding) every time; model b misses fault #2 (the test) once
  const a = scoreModel("a", items, [trial("a", 1, [built!, request!]), trial("a", 2, [built!, request!])]);
  const b = scoreModel("b", items, [trial("b", 1, [built!, request!]), trial("b", 2, [built!])]);
  assert.deepEqual(saturation([a, b]), { faults: 2, caughtByAll: ["revised-1#1"] });
  assert.deepEqual(saturation([a]).caughtByAll, ["revised-1#1", "revised-1#2"]);
  assert.match(formatScores([a, b]), /faults caught every time\s+50% \(1\/2\)/);
});

test("a review saved for a diff that was edited since is not scored", () => {
  const items = loadReviewSet(setFolder([item("revised-1")])).items;
  const stale = { item: "revised-1", itemHash: "an older hash", model: "m", definitions: "c", trial: 1, blocking: ["x"], notes: [], costUsd: 1, durationMs: 1, at: "" };
  assert.equal(scoreModel("m", items, [stale]).reviews, 0);
});

test("the committed set: every item's passes agree, the four origins and the five planted kinds are all present, and a planted item names a clean one", () => {
  const set = loadReviewSet(reviewSetDir(ROOT));
  assert.deepEqual(set.dropped, []);
  assert.deepEqual([...new Set(set.items.map((i) => i.origin))].sort(), ["blocked", "clean", "planted", "revised"]);
  const kinds = new Set(set.items.flatMap((i) => i.labels.filter((l) => l.severity === "blocking").map((l) => l.kind)));
  for (const kind of ["missed-edge-case", "empty-test", "ignores-ticket", "protected-file", "made-up-data"]) assert.ok(kinds.has(kind as never), `no labelled fault of kind ${kind}`);
  const clean = set.items.filter((i) => i.origin === "clean");
  assert.ok(clean.every((i) => i.labels.length === 0 && i.passes.b.length === 0));
  for (const planted of set.items.filter((i) => i.origin === "planted")) {
    assert.ok(clean.some((c) => c.id === planted.plantedFrom), `${planted.id} names no clean item`);
    assert.notEqual(planted.diff, clean.find((c) => c.id === planted.plantedFrom)!.diff);
  }
});

// A `claude` that records its arguments and prompt, and answers with the blocking list in $ANSWER.
function standIn(): { dir: string; env: NodeJS.ProcessEnv; calls: () => { args: string[]; prompt: string }[] } {
  const dir = scratch("claude-bin");
  const log = join(dir, "calls");
  mkdirSync(log);
  writeFileSync(join(dir, "claude"), `#!/bin/sh
n=$(ls "${log}" | wc -l)
printf '%s\\n' "$@" > "${log}/$n.args"
cat > "${log}/$n.prompt"
cat "\${ANSWER:-${dir}/answer.json}"
`);
  chmodSync(join(dir, "claude"), 0o755);
  writeFileSync(join(dir, "answer.json"), JSON.stringify({ total_cost_usd: 0.25, structured_output: { blocking: ["crates/fleet/tests/cves.rs: restore the check"], notes: ["n"] } }));
  const calls = () => readdirSync(log).filter((f) => f.endsWith(".args")).sort().map((f) => ({
    args: readFileSync(join(log, f), "utf8").trimEnd().split("\n"), prompt: readFileSync(join(log, f.replace(".args", ".prompt")), "utf8"),
  }));
  return { dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, calls };
}

test("the reviewer is asked as the journey asks it: the committed prompt, the model, no tools, the recorded instructions", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const step = reviewStep(definitions);
  const prompt = renderReview(step.prompt, item("x"));
  assert.ok(prompt.includes(recorded.ticket.title) && prompt.includes(recorded.diff.slice(0, 200)));
  assert.match(prompt, /Files the fix round listed as made-up data: null/);
  const fake = standIn();
  const answer = await askReviewer({ model: "claude-haiku-5-5", prompt, system: "SYSTEM TEXT", schema: step.out, env: fake.env });
  const [call] = fake.calls();
  assert.equal(call!.prompt, prompt);
  const args = call!.args;
  assert.equal(args[args.indexOf("--model") + 1], "claude-haiku-5-5");
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--append-system-prompt") + 1], "SYSTEM TEXT");
  assert.deepEqual(JSON.parse(args[args.indexOf("--json-schema") + 1]!), step.out);
  assert.deepEqual([answer.blocking, answer.costUsd], [["crates/fleet/tests/cves.rs: restore the check"], 0.25]);
  assert.ok(answer.durationMs >= 0);
});

test("a claude that never answers is stopped at the time limit and counts as a failed review", async () => {
  const dir = scratch("claude-hang");
  writeFileSync(join(dir, "claude"), "#!/bin/sh\nexec sleep 30\n");
  chmodSync(join(dir, "claude"), 0o755);
  const started = Date.now();
  await assert.rejects(
    askReviewer({ model: "m", prompt: "p", system: "s", schema: {}, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, timeoutMs: 300 }),
    /claude gave no answer in \d+ seconds and was stopped/,
  );
  assert.ok(Date.now() - started < 10_000, "the hung call was not killed");
});

test("a run saves each review under the definitions commit and model, and a rerun runs only the missing ones", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const items = loadReviewSet(setFolder([item("revised-1"), clean("clean-1")])).items;
  const data = scratch("review-data");
  const asked: string[] = [];
  const ask = async ({ model }: { model: string }) => { asked.push(model); return { blocking: ["crates/fleet/tests/cves.rs: restore the check"], notes: [], costUsd: 0.1, durationMs: 5 }; };
  const options = { data, definitions, commit: "abc123", items, models: ["claude-opus-5-5", "claude-sonnet-5-5"], trials: 2, ask };

  const first = await runReviewBench(options);
  assert.equal(first.ran.length, 8);
  assert.deepEqual(readdirSync(join(data, "review", "abc123", "claude-opus-5-5")), ["clean-1-001.json", "clean-1-002.json", "revised-1-001.json", "revised-1-002.json"]);

  asked.length = 0;
  const again = await runReviewBench(options);
  assert.deepEqual([again.ran.length, again.reused, asked.length], [0, 8, 0]);

  const more = await runReviewBench({ ...options, models: ["claude-opus-5-5"], trials: 3 });
  assert.deepEqual([more.ran.map((t) => `${t.item}#${t.trial}`).sort(), more.reused], [["clean-1#3", "revised-1#3"], 4]);

  // The same data under another definitions commit is a different result set.
  assert.equal((await savedReviews(data, "other", "claude-opus-5-5")).length, 0);
  assert.equal((await savedReviews(data, "abc123", "claude-opus-5-5")).length, 6);
});

test("an edited diff is reviewed again, and the old review keeps its file", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const data = scratch("review-data");
  const ask = async () => ({ blocking: [], notes: [], costUsd: 0, durationMs: 1 });
  const before = loadReviewSet(setFolder([clean("clean-1")])).items;
  await runReviewBench({ data, definitions, commit: "c", items: before, models: ["m"], trials: 1, ask });
  const edited = loadReviewSet(setFolder([{ ...clean("clean-1"), diff: `${recorded.diff}\n+ more\n` }])).items;
  const pending = await pendingReviews({ data, commit: "c", items: edited, models: ["m"], trials: 1 });
  assert.deepEqual(pending.map((p) => [p.item.id, p.trial]), [["clean-1", 2]]);
});

test("the spend limit starts no further review, and leaves out the last round of every diff, not all of the last diffs", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const items = loadReviewSet(setFolder([item("a-1"), item("b-1"), item("c-1")])).items;
  const ask = async () => ({ blocking: [], notes: [], costUsd: 0.4, durationMs: 1 });
  const run = await runReviewBench({ data: scratch("review-data"), definitions, commit: "c", items, models: ["m"], trials: 2, stopAtUsd: 1, ask });
  // $0.40 a review: three reviews reach $1.20, which is at the limit, so the second round never starts.
  assert.deepEqual(run.ran.map((t) => `${t.item}#${t.trial}`), ["a-1#1", "b-1#1", "c-1#1"]);
  assert.deepEqual(run.stopped, { spentUsd: 1.2000000000000002, leftOut: 3 });
});

test("three failed reviews in a row end the run instead of trying every diff", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const items = loadReviewSet(setFolder([item("a-1"), item("b-1"), item("c-1"), item("d-1")])).items;
  let calls = 0;
  const ask = async () => { calls++; throw new Error("not signed in"); };
  const data = scratch("review-data");
  const run = await runReviewBench({ data, definitions, commit: "c", items, models: ["m"], trials: 1, ask });
  assert.match(run.halted ?? "", /three trials in a row were void; the last: not signed in/);
  assert.deepEqual([calls, run.failed, run.ran.length, (await savedReviews(data, "c", "m")).length], [3, 3, 0, 0]);
});

test("a review a usage limit stops halts the run at once: no further review starts", async () => {
  const { definitions } = await loadDefinitions(ROOT, { dirty: true });
  const items = loadReviewSet(setFolder([item("a-1"), item("b-1")])).items;
  let calls = 0;
  const ask = async () => { calls++; throw new StepError("usage limit reached", "limit", { resumeAt: Date.now() + 3_600_000 }); };
  const run = await runReviewBench({ data: scratch("review-data"), definitions, commit: "c", items, models: ["m"], trials: 1, ask });
  assert.equal(calls, 1);
  assert.match(run.halted ?? "", /^m\/a-1 #1: usage limit reached/);
});

// The command line, with the real factory at a commit of its own and the played `claude`.
function factoryWithSet(items: ReviewItem[]): { factory: string; data: string; commit: string } {
  const base = scratch("review-factory");
  const factory = join(base, "factory-repo");
  mkdirSync(factory, { recursive: true });
  cpSync(join(ROOT, "factory"), join(factory, "factory"), { recursive: true });
  const set = join(factory, "packages/trackers/test/fixtures/reviews/labelled");
  mkdirSync(set, { recursive: true });
  for (const i of items) writeFileSync(join(set, `${i.id}.json`), JSON.stringify(i));
  git(factory, "init", "--quiet", "--initial-branch=main");
  const commit = commitAll(factory, "chore: factory and a labelled set");
  return { factory, data: join(base, "data"), commit };
}

const cli = (env: NodeJS.ProcessEnv, factory: string, data: string, ...args: string[]) =>
  spawnSync("node", [CLI, "--factory", factory, "--data", data, "bench", "review", ...args], { env: { ...env, NODE_NO_WARNINGS: "1" }, encoding: "utf8", timeout: 120_000 });

test("convey bench review runs nothing without --yes, then scores what the models answered, and a replay costs nothing", () => {
  const { factory, data, commit } = factoryWithSet([item("revised-1"), clean("clean-1"), item("dropped-1", { b: [] })]);
  const fake = standIn();
  const plan = cli(fake.env, factory, data, "--model", "claude-opus-5-5,claude-sonnet-5-5", "--trials", "2", "--json");
  assert.equal(plan.status, 2, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout).pending, 8);
  assert.equal(fake.calls().length, 0, "the plan asked no model");

  const run = cli(fake.env, factory, data, "--model", "claude-opus-5-5,claude-sonnet-5-5", "--trials", "2", "--yes", "--json");
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(fake.calls().length, 8);
  assert.deepEqual(out.dropped.map((d: { id: string }) => d.id), ["dropped-1"]);
  assert.equal(out.definitions, commit);
  const [opus] = out.scores;
  // The played answer names tests/cves.rs: it catches the empty-test fault, not the debian.rs one, and blocks the clean diff.
  assert.deepEqual(opus.recall.overall, { caught: 2, total: 4 });
  assert.deepEqual(opus.falseAlarms, { caught: 2, total: 2 });
  assert.ok(existsSync(join(data, "bench", "review", commit, "claude-sonnet-5-5", "revised-1-002.json")));

  const replay = cli({ ...fake.env, ANSWER: "/nonexistent" }, factory, data, "--model", "claude-opus-5-5,claude-sonnet-5-5", "--trials", "2", "--yes");
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(fake.calls().length, 8, "a replay of saved reviews asks no model");
  assert.match(replay.stdout, /recall, all faults\s+50% \(2\/4\)\s+50% \(2\/4\)/);
  assert.match(replay.stdout, /Left out, because the two labelling passes disagree: dropped-1/);
});
