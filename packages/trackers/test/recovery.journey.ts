// Intent: FOUN-13's recovery piece with its steps where they really run: one 529
// then success delivers; one failed push then success makes one change request; a
// usage limit parks the run, releases its container and goes on after a restart;
// retry from implement pays for no second plan; the daily cap holds the next
// run; and replay of each calls no model. The factory, Claude Code, the
// container, git and the forge are the real ones; only the model API is played.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ClaudeCode } from "@conveyor/agent";
import { Engine, loadDefinitions, replay, Scheduler, SqliteJournal, type Forge, type Workflow } from "@conveyor/kernel";
import { DockerExecutor } from "@conveyor/sandbox";
import { LocalForge, TicketDeliverer } from "@conveyor/trackers";
import { CREDENTIAL, withStandIn, type Asked, type Turn } from "../../agent/test/support.ts";
import { box, FIXED, git, ticket } from "./support.ts";

const structured = (input: object): Turn => ({ tool: "StructuredOutput", input });
const writes = (content: string): Turn => ({ tool: "Bash", input: { command: `cat > src/slug.js <<'END'\n${content}END` } });
const PLAN = structured({ summary: "Trim the title.", steps: ["Change slug()"], files: ["src/slug.js"], risks: [], needs_input: false });
const CHANGE = structured({ summary: "Slugs no longer keep extra spaces.", tests_added: [], notes: [], made_up: [] });
const REVIEW = structured({ blocking: [], notes: [], made_up: [] });
const OVERLOADED: Turn = { status: 529, type: "overloaded_error", message: "Overloaded" };
/** Claude Code tries a 529 once more by itself, so the engine sees an error only after two of them. */
const OVERLOADED_TWICE = [OVERLOADED, OVERLOADED];
const BRANCH = "conveyor/sa-1-slugs-keep-extra-spaces-as-dashes";

const containers = (runId: string) =>
  execFileSync("docker", ["ps", "--all", "--format", "{{.Names}}", "--filter", `name=${runId}`], { encoding: "utf8" }).trim();

/** careful-development, which waits for plan approval, with its fixed wait cut to a second, so that a journey does not sit through it. */
async function standard(root: string): Promise<{ loaded: Awaited<ReturnType<typeof loadDefinitions>>; graph: Workflow }> {
  const loaded = await loadDefinitions(root);
  const flow = loaded.definitions.workflows["careful-development"]!;
  const steps = Object.fromEntries(Object.entries(flow.steps).map(([id, s]) => [id, s.backoff ? { ...s, backoff: "1s" } : s]));
  return { loaded, graph: { ...flow, steps } };
}

function start(options: { push?: () => void } = {}) {
  const made = box();
  const turns: Turn[] = [PLAN];
  const asked: Asked[] = [];
  /** A forge whose push can be made to fail, as a network does. */
  const forge = (): Forge => {
    const real = new LocalForge(join(made.factory, ".conveyor/example/forge.git"));
    return {
      pushBranch: async (push) => {
        options.push?.();
        return real.pushBranch(push);
      },
      fetchBranch: (repository, branch) => real.fetchBranch(repository, branch),
      findChangeRequest: (branch) => real.findChangeRequest(branch),
      openChangeRequest: (request) => real.openChangeRequest(request),
    };
  };
  /** An engine as a new process would make it, over the same data folder. */
  const engine = () => new Engine({
    store: new SqliteJournal(join(made.data, "journal.sqlite")),
    dataDir: made.data,
    executor: withStandIn(new DockerExecutor({ model: { upstream: "http://stand-in:8080", header: "authorization", value: CREDENTIAL } }), turns, asked),
    backends: { agent: new ClaudeCode({ resumeMarginMs: 0 }), deliver: new TicketDeliverer(forge) },
  });
  const create = async (conveyor: Engine) => {
    const { loaded, graph } = await standard(made.factory);
    return conveyor.createRun({ loaded, root: made.factory, project: "sample", ticket: ticket("slug-spaces"), graph });
  };
  return { made, turns, asked, engine, create };
}

/** Plans, then approves, and drives the rest with the model saying `rest`. */
async function approved(conveyor: Engine, runId: string, turns: Turn[], rest: Turn[]) {
  assert.equal(await conveyor.drive(runId), "waiting");
  turns.splice(0, turns.length, ...rest);
  await conveyor.answerGate(runId, "approve", "approve");
  return conveyor.drive(runId);
}

const attempts = async (conveyor: Engine, runId: string, step: string) =>
  (await conveyor.store.events(runId)).filter((e) => e.type === "step.finished" && e.step === step)
    .map((e) => [e.payload.status, e.payload.final, e.payload.errorClass ?? null]);

test("one 529 from the model, then success, delivers", { timeout: 300_000 }, async () => {
  const { made, turns, asked, engine, create } = start();
  const conveyor = engine();
  const runId = await create(conveyor);
  const state = await approved(conveyor, runId, turns, [...OVERLOADED_TWICE, writes(FIXED), CHANGE, REVIEW]);
  assert.equal(state, "delivered");
  assert.deepEqual(await attempts(conveyor, runId, "implement"), [["error", false, "passing"], ["succeeded", true, null]]);
  assert.equal(git(made.forge, "show", `${BRANCH}:src/slug.js`), FIXED.trim());

  const calls = asked.length;
  assert.deepEqual((await replay(conveyor, runId)).difference, null);
  assert.equal(asked.length, calls, "replay called the model");
  await conveyor.store.close();
});

test("one failed push, then success, makes one change request", { timeout: 300_000 }, async () => {
  let pushes = 0;
  const { made, turns, engine, create, asked } = start({
    push: () => {
      if (++pushes === 1) throw new Error("git push conveyor: fatal: unable to access 'https://forge.example/repo.git/': Could not resolve host: forge.example");
    },
  });
  const conveyor = engine();
  const runId = await create(conveyor);
  assert.equal(await approved(conveyor, runId, turns, [writes(FIXED), CHANGE, REVIEW]), "delivered");
  assert.equal(pushes, 2);
  assert.deepEqual(await attempts(conveyor, runId, "deliver"), [["error", false, "passing"], ["succeeded", true, null]]);
  assert.deepEqual(readdirSync(join(made.forge, "change-requests")).filter((f) => f.endsWith(".md")), [`${BRANCH.replace("/", "--")}.md`], "one change request");
  assert.equal(git(made.forge, "rev-list", "--count", `main..${BRANCH}`), "1");

  const calls = asked.length;
  assert.deepEqual((await replay(conveyor, runId)).difference, null);
  assert.equal(asked.length, calls, "replay called the model");
  await conveyor.store.close();
});

// Intent: also "the run goes on from the files already written instead of starting that step over and paying for it twice".
test("a usage limit parks the run and frees its container, and a restarted engine goes on from its files at the reset time", { timeout: 300_000 }, async () => {
  const { made, turns, asked, engine, create } = start();
  const first = engine();
  const runId = await create(first);
  const resetsAt = Math.floor(Date.now() / 1000) + 25;
  const limit: Turn = {
    status: 429, type: "rate_limit_error", message: "Claude usage limit reached.",
    headers: {
      "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetsAt),
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
    },
  };
  const state = await approved(first, runId, turns, [writes(FIXED), limit]);
  assert.equal(state, "parked");
  const row = (await first.store.run(runId))!;
  assert.deepEqual([row.state, row.resumeAt, row.finishedAt], ["parked", resetsAt * 1000, null]);
  assert.equal(containers(runId), "", "the run's container is released");
  const [parked] = (await first.store.events(runId)).filter((e) => e.type === "step.finished" && e.payload.parked);
  assert.deepEqual([parked!.step, parked!.payload.errorClass, parked!.payload.resumeAt], ["implement", "limit", resetsAt * 1000]);
  await first.store.close();

  // A new process: too early, it leaves the run alone; at the reset time it goes on.
  // The implementer writes nothing more: what is delivered is what it wrote before the limit.
  turns.splice(0, turns.length, CHANGE, REVIEW);
  const second = engine();
  const early = await new Scheduler(second).drain();
  assert.equal(early.size, 0, "nothing starts before the limit lifts");
  assert.equal(asked.length, 3, "the plan, the edit and the one refused request; no more");
  await sleep(Math.max(0, resetsAt * 1000 - Date.now()) + 200);
  const states = await new Scheduler(second).drain();
  assert.deepEqual([...states], [[runId, "delivered"]]);
  assert.deepEqual(await attempts(second, runId, "implement"), [["error", false, "limit"], ["succeeded", true, null]]);
  assert.equal(git(made.forge, "show", `${BRANCH}:src/slug.js`), FIXED.trim());
  assert.match(JSON.stringify(asked[3]!.body.messages), /An earlier session worked on this and was stopped before it finished: Claude Code failed: .*limit/);

  const calls = asked.length;
  assert.deepEqual((await replay(second, runId)).difference, null);
  assert.equal(asked.length, calls, "replay called the model");
  await second.store.close();
});

test("retry from implement pays for no second plan", { timeout: 300_000 }, async () => {
  const { made, turns, asked, engine, create } = start();
  const conveyor = engine();
  const runId = await create(conveyor);
  const invalid = structured({ nope: 1 });
  assert.equal(await approved(conveyor, runId, turns, [writes(FIXED), invalid, invalid]), "failed");
  const plan = (await conveyor.store.steps(runId)).find((s) => s.step === "plan")!;
  const before = await conveyor.store.events(runId);
  const requests = asked.length;

  turns.splice(0, turns.length, writes(FIXED), CHANGE, REVIEW);
  assert.deepEqual(await conveyor.retry(runId, { from: "implement" }), { keep: 3, from: "implement" });
  assert.equal(await conveyor.drive(runId), "delivered");
  const after = await conveyor.store.events(runId);
  assert.deepEqual(after.slice(0, before.length), before, "nothing before the retry is rewritten");
  assert.deepEqual((await conveyor.store.steps(runId)).find((s) => s.step === "plan"), plan, "the plan was not run again, or paid for again");
  assert.equal(asked.length - requests, 3, "an implementer's two requests and the review; no planner");
  assert.equal(git(made.forge, "show", `${BRANCH}:src/slug.js`), FIXED.trim());

  const calls = asked.length;
  assert.deepEqual((await replay(conveyor, runId)).difference, null);
  assert.equal(asked.length, calls, "replay called the model");
  await conveyor.store.close();
});

test("the daily cap holds the next run while the first one finishes", { timeout: 300_000 }, async () => {
  const { turns, asked, engine, create } = start();
  const conveyor = engine();
  const [first, second] = [await create(conveyor), await create(conveyor)];
  // One dollar cent is below what a plan costs, so the second run is held once the first has spent.
  const states = await new Scheduler(conveyor, { concurrency: 1, dailyCapUsd: 0.0001 }).drain();
  assert.deepEqual([...states], [[first, "waiting"]]);
  const held = (await conveyor.store.run(second))!;
  assert.equal(held.state, "queued");
  assert.match(held.reason!, /^daily cap \$0\.0001 reached: \$0\.\d+ spent in the last 24 hours at list price/);

  // The first is at its plan gate, and answered, it finishes although the cap is reached.
  turns.splice(0, turns.length, writes(FIXED), CHANGE, REVIEW);
  await conveyor.answerGate(first, "approve", "approve");
  const finished = await new Scheduler(conveyor, { concurrency: 1, dailyCapUsd: 0.0001 }).drain([first]);
  assert.deepEqual([...finished], [[first, "delivered"]]);
  assert.equal((await conveyor.store.run(second))!.state, "queued", "still held");

  const calls = asked.length;
  assert.deepEqual((await replay(conveyor, first)).difference, null);
  assert.equal(asked.length, calls, "replay called the model");
  await conveyor.store.close();
});
