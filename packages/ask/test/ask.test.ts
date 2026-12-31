// Intent: FOUN-91, the read-tools part of FOUN-88's approved plan - eight
// read-only tools over Conveyor's records, each answer at most 8,000 characters,
// saying what was left out and how to ask for it, redacted; definitions read
// only as committed; figures that match convey stats.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { diagnose, diagnosisLines, factoryVersion, migrateTickets, writeHealth } from "@conveyor/kernel";
import { askTools, MAX_ANSWER, type Source } from "@conveyor/ask";
import { clean, sandbox, write } from "../../kernel/test/support.ts";
import { ALL, FIRST_46, OUT_OF_TURNS, recording, replayed, RETRIED, REVISION, SECOND_46, type Recording } from "./recordings.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));

async function asking(recordings: Recording[] = ALL.map(recording), more: Partial<Source> = {}) {
  const records = await replayed(recordings);
  const tools = askTools({ ...records, root: ROOT, ...more });
  const ask = (name: string, args: { [key: string]: unknown } = {}) => tools.find((t) => t.name === name)!.answer(args);
  return { ...records, tools, ask };
}

/** What `convey stats` prints for the same journal, each measure as `name value`. */
function cliStats(dataDir: string, ...args: string[]): string[] {
  const run = spawnSync(process.execPath, [CLI, "stats", "--data", dataDir, ...args], { encoding: "utf8", env: clean() });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split("\n").filter((l) => l.startsWith("    ")).map((l) => l.trim().split(/\s+/).join(" "));
}
const measured = (answer: string) => answer.split("\n").filter((l) => l.startsWith("    ")).map((l) => l.trim().replace(":", ""));

/** Every page of an answer, following the offset each one names. */
async function pages(ask: (name: string, args: { [key: string]: unknown }) => Promise<string>, name: string, args: { [key: string]: unknown }) {
  const all: string[] = [];
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const answer: string = await ask(name, { ...args, offset });
    assert.ok(answer.length <= MAX_ANSWER, `${answer.length} characters`);
    all.push(answer);
    const next = /call \w+ again with the same arguments and offset=(\d+)/.exec(answer);
    offset = next ? Number(next[1]) : undefined;
  }
  return all;
}

test("a retried run's story is told in order, with its cost, gates, retry and change outcome", async () => {
  const { ask } = await asking();
  const story = await ask("run_story", { run: RETRIED });
  const order = [
    /gate approve opened \[approve\|reject\]/, /gate approve answered approve after 14m 10s/, /implement: succeeded 6m 24s, \$2\.3260, 54 turns/,
    /recheckChecks: failed .*failed: test/, /run finished needs_person/, /RUN RETRIED from recheckChecks, 9 finished steps kept/,
    /recheckChecks, attempt 2: succeeded/, /run finished delivered/, /change request merged; 0 commits by people, 1 revisions/,
  ];
  const at = order.map((line) => story.search(line));
  assert.ok(at.every((i) => i >= 0), `${at}\n${story}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  // The sum of what the recording's finished steps cost.
  assert.match(story, /cost \$4\.2233 list price.*1 retry of the run/);
});

// Intent: CNV-155 - the ask tools say why a run stopped, in the same lines as the kernel's diagnosis, the CLI and run_get.
test("a failed run's diagnosis reads the same in find_runs, run_story and the kernel", async () => {
  const { ask, store } = await asking([recording(OUT_OF_TURNS), recording(SECOND_46)]);
  const lines = diagnosisLines(diagnose(await store.events(OUT_OF_TURNS))!, "plain").join("\n");
  assert.match(lines, /^  What happened\n    "implement" stopped: the agent used its limit of 60 turns before it finished\.\n  Possible fix\n    Run `convey retry r-mxr4m9us-5259ab`: the agent goes on from the files it left\./);
  const found = await ask("find_runs", {});
  assert.ok(found.includes(`GH-84 failed`) && found.includes(`]\n${lines}`), found);
  assert.ok((await ask("run_story", { run: OUT_OF_TURNS })).includes(`\nstate failed: step "implement" could not run\n${lines}\n`));
  assert.ok(!(await ask("run_story", { run: SECOND_46 })).includes("What happened"), "a run that did not fail has none");
});

test("a ticket with several runs gives its newest run and names the others", async () => {
  const { ask } = await asking();
  const story = await ask("run_story", { run: "gh-85" });
  assert.ok(story.startsWith(`${REVISION}: seymour GH-85`), story);
  assert.ok(story.includes(`other runs of GH-85: ${RETRIED} (delivered`), story);
  const found = await ask("find_runs", { ticket: "GH-46" });
  assert.match(found, /^2 runs match/);
  assert.deepEqual(found.split("\n").slice(1).map((l) => l.split(" ")[0]), [SECOND_46, FIRST_46]);
  assert.match(await ask("find_runs", { state: "failed", since: "2026-12-16" }), new RegExp(`^1 runs match[^\n]*\n${OUT_OF_TURNS} seymour GH-84 failed`));
  await assert.rejects(ask("run_story", { run: "GH-9999" }), /no run or ticket "GH-9999"; find_runs lists them/);
});

// Intent: GH-5's "old ids and links keep resolving": after `convey tickets migrate` the
// recorded Seymour runs are found by their GH-n ids and by their new SYM-n ones.
test("after the ticket migration the runs answer to their old and new ids", async () => {
  const { ask, store } = await asking();
  const plan = await migrateTickets(store, { seymour: { id: "seymour" } }, { apply: true });
  assert.deepEqual(plan.lines, ["seymour: 5 runs GH-n -> SYM-n"]);
  for (const run of ["GH-85", "sym-85"]) {
    const story = await ask("run_story", { run });
    assert.ok(story.startsWith(`${REVISION}: seymour SYM-85`), story);
    assert.ok(story.includes(`other runs of SYM-85: ${RETRIED} (delivered`), story);
  }
  for (const ticket of ["GH-46", "SYM-46"]) {
    const found = await ask("find_runs", { ticket });
    assert.deepEqual(found.split("\n").slice(1).map((l) => l.split(" ").slice(0, 3).join(" ")), [`${SECOND_46} seymour SYM-46`, `${FIRST_46} seymour SYM-46`]);
  }
  assert.match(await ask("step_detail", { run: "GH-84", step: "implement" }), /error \(limit\): the agent reached its limit of 60 turns/);
  assert.match(await ask("find_runs", { state: "failed", since: "2026-12-16" }), new RegExp(`\n${OUT_OF_TURNS} seymour SYM-84 failed`));
});

test("step_detail gives a step's error, its failing tests and the plan", async () => {
  const { ask } = await asking();
  assert.match(await ask("step_detail", { run: "GH-84", step: "implement" }), /error \(limit\): the agent reached its limit of 60 turns/);
  assert.match(await ask("step_detail", { run: RETRIED, step: "recheckChecks" }), /recheckChecks visit 1[^]*attempt 1: failed[^]*attempt 2: succeeded/);
  assert.match(await ask("step_detail", { run: RETRIED, step: "plan" }), /plan:\n\s+summary: The Media page and the picker will show the smallest resized copy/);
  await assert.rejects(ask("step_detail", { run: RETRIED, step: "nope" }), /has no step "nope"; it has .*implement/);
});

test("metrics gives the figures of convey stats, for one run and for everything", async () => {
  const { ask, dataDir } = await asking();
  assert.deepEqual(measured(await ask("metrics", { run: RETRIED })), cliStats(dataDir, "--run", RETRIED));
  const everything = (await pages(ask, "metrics", { by: ["project"] })).join("\n");
  assert.deepEqual(measured(everything), cliStats(dataDir, "--by", "project"));
});

test("a long answer is cut at 8,000 characters and says how to read the rest, which loses nothing", async () => {
  const { ask, dataDir } = await asking();
  const by = ["commit", "step", "model"];
  const answers = await pages(ask, "metrics", { by });
  assert.ok(answers.length > 1, "the answer was not long enough to be cut");
  assert.match(answers[0]!, /\[left out after this: \d+ characters, about \d+ lines\. To read them, call metrics again/);
  const rest = answers.map((a) => a.split("\n").filter((l) => !l.startsWith("[left out")).join("\n")).join("\n");
  assert.deepEqual(measured(rest), cliStats(dataDir, "--by", by.join(",")));
});

test("a secret in a log is not shown, and a picture is not searched", async () => {
  // The recorded run that ran out of turns, with a token printed into its first log.
  const run = recording(OUT_OF_TURNS);
  const [name, text] = Object.entries(run.artifacts)[0]!;
  const token = `ghp_${"a1B2".repeat(9)}`;
  run.artifacts[name] = `cloning with ${token}\n${text}`;
  const { ask } = await asking([run]);
  const found = await ask("search_log", { run: OUT_OF_TURNS, text: "cloning with" });
  assert.match(found, /^1 lines of [^]*cloning with \[redacted GitHub token\]/);
  assert.match(await ask("search_log", { run: OUT_OF_TURNS, text: token }), /^0 lines/);
});

test("search_log shows a few matches with their neighbours and says how many it left out", async () => {
  const { ask } = await asking();
  const one = await ask("search_log", { run: "GH-84", text: "duplicate entries for crate", context: 1 });
  assert.match(one, /from line 1 of 50\n1: warning\[duplicate\]: found 2 duplicate entries for crate 'block-buffer'\n2: /);
  const many = await ask("search_log", { run: "GH-84", text: "Compiling", matches: 2, context: 0 });
  assert.match(many, /Only the first 2 are shown, \d+ left out: raise matches/);
  assert.equal(many.split("\n").filter((l) => /^\d+: .*Compiling/.test(l)).length, 2, many);
});

test("now shows the health, a run waiting at its gate and the spending", async () => {
  // The retried run as it stood while its plan waited for a person.
  const run = recording(RETRIED);
  run.events = run.events.slice(0, run.events.findIndex((e) => e.type === "run.waiting") + 1);
  const { ask, dataDir } = await asking([run], { dailyCapUsd: 40 });
  writeHealth(dataDir, { pid: 7, writtenAt: Date.now(), diskBytes: null, polls: [{ project: "seymour", lastPollAt: null, lastOkAt: null, lastError: "rate limited", failures: 2, nextPollAt: null }] });
  const answer = await ask("now");
  assert.match(answer, /0 queued, 0 running, 1 waiting; seymour: not yet polled, failing ×2: rate limited/);
  assert.match(answer, new RegExp(`Runs not finished: 1\n${RETRIED} seymour GH-85 waiting at approve`));
  assert.match(answer, /Open gates, waiting for a person: 1\n[^\n]*step approve \[approve\|reject\]/);
  assert.match(answer, /last 24 hours: \$[\d.]+ of a daily cap of \$40/);
});

test("metrics warns when the two versions share no ticket, and not when they share one", async () => {
  const { ask } = await asking();
  assert.match(await ask("metrics", { compare: ["25dd7fb", "c6e78a8"] }), /Warning: the two versions share no ticket/);
  // The same recording once more, as a run of the same ticket at another version.
  const again = recording(SECOND_46);
  again.runId = "r-mxow8e7l-000000";
  again.events[0]!.payload.manifest.definitions.commit = "0".repeat(40);
  const shared = await asking([recording(SECOND_46), again]);
  assert.doesNotMatch(await shared.ask("metrics", { compare: ["25dd7fb", "0000000"] }), /Warning/);
});

test("now and settings give the chat's limit and spending apart from the runs', and only where there is a chat", async () => {
  const chat = { model: "claude-sonnet-5-5", turns: 12, usd: 0.5, minutes: 2, limitUsd: null as number | null, spentUsd: 0.0616 };
  const { ask } = await asking([], { dailyCapUsd: 40, chat: async () => chat });
  for (const name of ["now", "settings"]) {
    chat.limitUsd = null;
    assert.match(await ask(name), /^chat \(.*not counted in the runs\), last 24 hours: \$0\.0616 before this question, with no 24-hour limit \(dailyUsd is null\)$/m);
    chat.limitUsd = 1.5;
    assert.match(await ask(name), /^chat \(.*\$0\.0616 before this question, of a 24-hour limit of \$1\.5 \(dailyUsd\)$/m);
  }
  assert.match(await ask("now"), /^runs, last 24 hours: \$0\.0000 of a daily cap of \$40$/m);
  assert.match(await ask("settings"), /Daily cap of the runs: \$40\./);
  const without = await asking([]);
  for (const name of ["now", "settings"]) assert.doesNotMatch(await without.ask(name), /^chat/m);
});

test("settings reads the committed definitions, and takes no commit", async () => {
  const box = sandbox();
  write(box.factory, { "factory/projects/uncommitted.ts": 'import { project } from "@conveyor/kernel";\nexport default project("uncommitted", { repo: "x", environment: "node", gates: [], workflow: "docs-change" });\n' });
  const { ask, tools } = await asking([], { root: box.factory });
  const answer = await ask("settings");
  assert.match(answer, /^greeter: workflow /m);
  assert.match(answer, /^fix-and-test \(Fix and test\): /m);
  assert.match(answer, /^docs-change \(docs-change\): /m);
  assert.doesNotMatch(answer, /uncommitted/);
  const schema = tools.find((t) => t.name === "settings")!.inputSchema;
  assert.deepEqual(Object.keys(schema.properties), ["project", "offset"]);
  assert.equal(schema.additionalProperties, false);
  await assert.rejects(ask("settings", { project: "uncommitted" }), /no project "uncommitted"/);
});

// Intent: CNV-168 - Ask answers from a plain factory folder, asking git for nothing, and names the folder's version.
test("settings reads a plain factory folder as it is now and names its version", async () => {
  const box = sandbox();
  const plain = join(box.base, "plain");
  cpSync(fileURLToPath(new URL("../../kernel/test/fixtures/factory", import.meta.url)), plain, { recursive: true });
  assert.ok(!existsSync(join(plain, ".git")));
  const { ask } = await asking([], { root: plain, dataDir: box.data });
  const answer = await ask("settings");
  const version = (await factoryVersion(plain)).slice(0, 19);
  assert.match(answer, new RegExp(`^Settings of the plain factory folder as it is now, version ${version}\\.`));
  assert.match(answer, /^greeter: workflow /m);
  assert.match(answer, /^fix-and-test \(Fix and test\): /m);
});

test("guide lists the README's sections and gives the one asked for", async () => {
  const { ask } = await asking([]);
  assert.match(await ask("guide"), /- Recovery \(\d+ characters\)/);
  assert.match(await ask("guide", { section: "recovery" }), /^## Recovery\n[^]*convey retry <run>/);
});
