// Intent: the standard workflow's done-when with its steps where they really run:
// gates and Claude Code in the run's container, delivery from this computer into
// the bare repository, both outcomes replayed with no model call. The factory and
// Claude Code are the real ones; only the model API is played.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeCode } from "@conveyor/agent";
import { Engine, loadDefinitions, replay, SqliteJournal, type Ticket } from "@conveyor/kernel";
import { DockerExecutor } from "@conveyor/sandbox";
import { LocalForge, TicketDeliverer } from "@conveyor/trackers";
import { CREDENTIAL, withStandIn, type Asked, type Turn } from "../../agent/test/support.ts";
import { played } from "./harness.ts";
import { box, BROKEN, FIXED, git, ticket } from "./support.ts";

const structured = (input: object): Turn => ({ tool: "StructuredOutput", input });
const writes = (content: string): Turn => ({ tool: "Bash", input: { command: `cat > src/slug.js <<'END'\n${content}END` } });
const PLAN = structured({ summary: "Trim the title.", steps: ["Change slug()"], files: ["src/slug.js"], risks: [], needs_input: false });
const CHANGE = structured({ summary: "Slugs no longer keep extra spaces.", tests_added: [], notes: [], made_up: [] });

/** Plans, approves, and drives the rest, with what the model says in each of the two drives. */
async function through(work: Ticket, rest: Turn[]) {
  const made = box();
  const asked: Asked[] = [];
  const turns: Turn[] = [PLAN];
  const engine = new Engine({
    store: new SqliteJournal(join(made.data, "journal.sqlite")),
    dataDir: made.data,
    executor: withStandIn(new DockerExecutor({ model: { upstream: "http://stand-in:8080", header: "authorization", value: CREDENTIAL } }), turns, asked),
    backends: { agent: new ClaudeCode(), deliver: new TicketDeliverer((p) => new LocalForge(join(made.factory, p.tracker!.path as string))) },
  });
  const loaded = await loadDefinitions(made.factory);
  // careful-development, which always waits for a person at approve.
  const runId = await engine.createRun({ loaded, root: made.factory, project: "sample", ticket: work, workflow: "careful-development" });
  const waiting = await engine.drive(runId);
  assert.equal(waiting, "waiting", JSON.stringify((await engine.store.events(runId)).at(-1)?.payload));
  turns.splice(0, turns.length, ...rest);
  await engine.answerGate(runId, "approve", "approve");
  const state = await engine.drive(runId);
  const events = await engine.store.events(runId);
  const calls = asked.length;
  assert.deepEqual((await replay(engine, runId)).difference, null);
  assert.equal(asked.length, calls, "replay called the model");
  const errors = events.flatMap((e) => (e.type === "step.finished" && e.payload.error ? [`${e.step}: ${e.payload.error}`] : []));
  return { made, asked, runId, state, events, errors };
}

test("a ticket becomes a branch and a merge request from steps run in containers", async () => {
  const run = await through(ticket("slug-spaces"), [writes(FIXED), CHANGE, structured({ blocking: [], notes: [], made_up: [] })]);
  assert.equal(run.state, "delivered", run.errors.join("\n"));
  const branch = "conveyor/sa-1-slugs-keep-extra-spaces-as-dashes";
  assert.equal(git(run.made.forge, "show", `${branch}:src/slug.js`), FIXED.trim());
  const text = readFileSync(join(run.made.forge, "change-requests", `${branch.replace("/", "--")}.md`), "utf8");
  assert.match(text, /- Gates passed: test, style\n/);
  // The reviewer's request holds the diff, read on this computer from the run's checkpoints.
  assert.match(JSON.stringify(run.asked.at(-1)!.body.messages), /\+ {2}return title\.toLowerCase\(\)\.trim\(\)/);
  const offered = (run.asked.at(-1)!.body as unknown as { tools: { name: string }[] }).tools.map((t) => t.name).sort();
  // Claude Code adds its own placeholder, which calls nothing.
  assert.deepEqual(offered.filter((name) => name !== "DeferredToolPlaceholder"), ["Glob", "Grep", "Read", "StructuredOutput"], "the reviewer can only read");
});

test("a ticket whose tests cannot pass needs a person after two fix rounds, from containers", async () => {
  const run = await through(ticket("impossible"), [writes(BROKEN), CHANGE, CHANGE, CHANGE]);
  assert.equal(run.state, "needs_person", run.errors.join("\n"));
  const end = run.events.findLast((e) => e.type === "run.finished")!;
  assert.match(end.payload.reason, /"verify" still fails after 2 rounds/);
  assert.match(end.payload.stopped.output.results[0].output, /Release Notes/);
  assert.equal(git(run.made.forge, "branch", "--list", "conveyor/*"), "");
});

// Defect found by the Registry's merge request !288: its revision failed at the merge step with "not something we can
// merge", because a run's container held the branch's history and not the base branch's new commit.
test("a conflicting merge request is merged with its base branch in a container, resolved and pushed", async () => {
  const both = FIXED.replace("slug(title)", 'slug(title = "")');
  const t = await played("gitlab", { revises: [both] }, ["alice"], undefined, undefined, undefined, { executor: new DockerExecutor({}), waitMs: 5 * 60_000 });
  const run = t.start();
  await run.tick();
  t.say("alice", `/convey approve ${t.plan()}`);
  await run.tick();
  const first = t.head();
  t.pushAs("main", { "src/slug.js": 'export function slug(title = "") {\n  return title.toLowerCase().replaceAll(" ", "-");\n}\n' }, "fix: default the title");
  const base = t.head("main");
  t.say("alice", "/convey revise");
  await run.tick();
  const revision = (await run.runs()).find((r) => r.workflow === "revise-and-merge-base");
  assert.equal(revision?.state, "delivered", revision?.reason ?? "no revision ran");
  assert.deepEqual(t.hosted.git("rev-list", "--parents", "-n", "1", t.head()).split(" ").slice(1), [first, base]);
  assert.equal(t.hosted.git("show", `${t.branch}:src/slug.js`), both.trim());
});
