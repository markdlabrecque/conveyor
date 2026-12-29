// Intent: the captain's approved piece "Open pull requests that already fit the newest main" (FOUN-124, part
// fit-newest-main): a run starts from the target branch as it is when the run starts; before the first delivery the
// newest target branch is merged in; a clean merge reruns the gates; a conflict or failed gate goes to an agent, then
// gates and review run again, at most 2 rounds; after that the change request opens as before, with the conflict
// told; the size rule counts only the run's own change. The factory, the engine, git and the gates are the real ones;
// the tracker and the model are played.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { loadDefinitions, replay, repoPath } from "@conveyor/kernel";
import { GitHubForge, TicketDeliverer } from "@conveyor/trackers";
import { played } from "./harness.ts";
import { FIXED, REVISED, ticket, type Play } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

type Played = Awaited<ReturnType<typeof played>>;

/** What a person pushes to main while the run works: a slug() of their own, on the lines the run changes. */
const THEIRS = `/** A title as it appears in a web address. */
export function slug(title) {
  return title.toLowerCase().split(" ").join("-");
}
`;
const NOTES = { "docs/notes.md": "Notes.\n".repeat(60) };

/** A run approved and taken to its delivery, with `pushed` landing on main while the first review is made. */
async function delivered(pushed: { [path: string]: string }, play: Play = {}, settings?: string) {
  let t: Played;
  let tip = "";
  t = await played("github", {
    ...play,
    before: (agent) => {
      if (agent !== "reviewer" || tip) return;
      t.pushAs("main", pushed, "feat: something else");
      tip = t.head("main");
    },
  }, undefined, undefined, settings);
  const run = t.start();
  await run.tick();
  t.say("alice", `/convey approve ${t.plan()}`);
  await run.tick();
  const [first] = await run.runs();
  assert.equal(first!.state, "delivered");
  const events = await run.events();
  const steps = events.filter((e) => e.type === "step.finished").map((e) => e.step!);
  return {
    t, run, tip, events,
    /** The steps from the merge on. */
    after: steps.slice(steps.indexOf("update")),
    parent: t.head(`${t.branch}^`),
    file: (path: string) => t.hosted.git("show", `${t.branch}:${path}`) as string,
    body: t.hosted.pulls[0].body as string,
    replay: () => replay(run.engine, first!.runId),
  };
}

test("a run starts from the target branch as it is when the run starts, not when it was made", async () => {
  const t = await played("github", {});
  const run = t.start();
  const loaded = await loadDefinitions(t.made.factory);
  const project = loaded.definitions.projects.pilot!;
  await new TicketDeliverer(() => new GitHubForge(t.hosted.options)).refresh({ ...project, repo: repoPath(t.made.factory, t.made.data, project.repo) });
  const runId = await run.engine.createRun({ loaded, root: t.made.factory, project: "pilot", ticket: ticket("slug-spaces") });
  const taken = (await run.engine.manifest(runId)).baseCommit;
  t.pushAs("main", NOTES, "docs: notes");
  assert.notEqual(t.head("main"), taken);
  await run.engine.drive(runId);
  assert.equal((await run.engine.manifest(runId)).baseCommit, t.head("main"));
});

test("a clean merge reruns the gates, with no agent, and opens on the newest target branch", async () => {
  const d = await delivered(NOTES);
  assert.deepEqual(d.after, ["update", "remerged", "deliver"]);
  assert.equal(d.parent, d.tip);
  assert.equal(d.file("src/slug.js"), FIXED.trim());
  assert.equal(d.file("docs/notes.md"), NOTES["docs/notes.md"].trim());
  assert.equal((await d.replay()).difference, null);
});

test("a clean merge works on a computer with no git identity", async () => {
  const saved = { ...process.env };
  // No system or user config, and git may not guess an identity from the user and host names.
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.useConfigOnly", GIT_CONFIG_VALUE_0: "true",
  });
  for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete process.env[name];
  try {
    const d = await delivered(NOTES);
    assert.deepEqual(d.after, ["update", "remerged", "deliver"]);
    assert.equal(d.parent, d.tip);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});

test("the size rule counts only the run's own change, not what the target branch brought", async () => {
  // The run's change is a few lines; the target branch brought 60.
  const d = await delivered(NOTES, {}, "rules: { maxLines: 30 },");
  assert.deepEqual(d.after, ["update", "remerged", "deliver"]);
  assert.equal(d.parent, d.tip);
});

test("a conflict goes to an agent, then the gates and the review run; a blocking finding takes the second round", async () => {
  const d = await delivered({ "src/slug.js": THEIRS }, { writes: [FIXED, FIXED, REVISED], blocking: [[], ["Underscores are lost."], []] });
  assert.deepEqual(d.after, ["update", "mend", "remerged", "rereview", "mend", "remerged", "rereview", "deliver"]);
  assert.equal(d.parent, d.tip);
  assert.equal(d.file("src/slug.js"), REVISED.trim());
  assert.ok(!d.body.includes("Conflicts with"));
  assert.equal((await d.replay()).difference, null);
});

test("a gate that fails after a clean merge goes to an agent", async () => {
  const underscores = `import assert from "node:assert/strict";
import { test } from "node:test";
import { slug } from "../src/slug.js";

test("underscores separate words", () => assert.equal(slug("a_b"), "a-b"));
`;
  const d = await delivered({ "test/underscores.test.js": underscores }, { writes: [FIXED, REVISED] });
  assert.deepEqual(d.after, ["update", "remerged", "mend", "remerged", "rereview", "deliver"]);
  assert.equal(d.parent, d.tip);
  assert.equal(d.file("src/slug.js"), REVISED.trim());
});

test("after 2 rounds that do not fit, it opens on the commit it started from, with the conflict told", async () => {
  const BROKEN = "export const slug = (title) => title;\n";
  const d = await delivered({ "src/slug.js": THEIRS }, { writes: [FIXED, BROKEN] });
  assert.deepEqual(d.after, ["update", "mend", "remerged", "mend", "remerged", "deliver"]);
  assert.notEqual(d.parent, d.tip);
  assert.equal(d.parent, d.t.hosted.git("rev-parse", `${d.tip}^`));
  assert.equal(d.file("src/slug.js"), FIXED.trim());
  assert.match(d.body, /\*\*Conflicts with [^*]+\*\* in `src\/slug\.js`\./);
  // The gates it reports are those of the tree it ships, not of the merge it left out.
  assert.match(d.body, /- Gates passed: test, style/);
  assert.equal((await d.replay()).difference, null);
});
