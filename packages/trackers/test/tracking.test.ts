// Intent: FOUN-39 piece 2 ("keep issues and merge requests true to the run"), on both played trackers - a
// retried run is not cancelled by the next poll; a reaction on an approve command does not void it, a real edit
// does; a merge or close takes conveyor:review off the issue, also for an outcome recorded before that was done;
// a project's title pattern, stage labels and close-on-merge are followed; a restart posts and labels nothing
// twice; replay calls no model. FOUN-47: an issue carries one stage label of Conveyor's after each step, none after a
// cancel or a close, and a person's labels stay, on trackers that replace no scoped label. The factory, the engine
// and git are the real ones; the tracker and model are played.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { loadDefinitions, replay, validate, type Event, type RunRow } from "@conveyor/kernel";
import { endText, reviseText } from "@conveyor/trackers";
import { played } from "./harness.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const TITLE = "{ pattern: \"{type}: #{number} {subject}\", types: { bug: \"fix\", feature: \"feat\" }, fallback: \"chore\" }";
// The Registry's stages. `remove` names a label that Conveyor does not set itself.
const settings = (close: boolean) => `tracking: { title: ${TITLE}, closeOnMerge: ${close}, labels: {
    start: { add: ["stage::building"], remove: ["stage::triage"] }, review: { add: ["stage::review"] }, merge: { add: ["stage::ready-to-release"] } } },`;
/** The labels people had put on Registry issue 263 when its run started. */
const PERSONS = ["feature", "priority::next", "risk::data", "stage::ready"];
const noun = (kind: string) => (kind === "gitlab" ? "merge request" : "pull request");

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("a retried needs_person run is relabelled and goes on; closing the issue later still cancels it", async () => {
      const t = await played(kind, {});
      const run = t.start();
      for (const reason of ["one", "two", "three"]) {
        await run.tick();
        t.say("alice", `/convey reject ${reason}`);
      }
      await run.tick();
      const [ended] = await run.runs();
      assert.equal(ended!.state, "needs_person");
      assert.deepEqual(t.labels(), ["conveyor:needs-person"]);
      await run.engine.retry(ended!.runId, { from: "plan" });
      await run.tick();
      assert.notEqual((await run.runs())[0]!.state, "cancelled");
      assert.ok(!t.labels().includes("conveyor:needs-person"), `still labelled ${t.labels()}`);
      assert.ok(t.labels().some((l) => ["conveyor:running", "conveyor:approval"].includes(l)), `labelled ${t.labels()}`);
      t.issue.state = "closed";
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "cancelled");
    });

    test("a reaction on an approve command does not void it, and a real edit does", async () => {
      const reacted = await played(kind, {});
      const run = reacted.start();
      await run.tick();
      const plan = reacted.plan();
      reacted.say("alice", `/convey approve ${plan}`);
      reacted.react("bob", { holds: `/convey approve ${plan}`, content: kind === "github" ? "+1" : "thumbsup" });
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");

      const edited = await played(kind, {});
      const second = edited.start();
      await second.tick();
      const text = `/convey approve ${edited.plan()}`;
      edited.say("alice", text);
      (edited.hosted as any).edit(edited.issue, text);
      await second.tick();
      assert.equal((await second.runs())[0]!.state, "waiting");
    });

    test("a merge takes conveyor:review off, follows the project's settings, and a restart changes and posts nothing", async () => {
      const t = await played(kind, {}, ["alice"], undefined, settings(true));
      t.issue.labels.push("bug", "stage::ready");
      const run = t.start();
      await run.tick();
      assert.deepEqual(t.labels(), ["bug", "conveyor:approval", "stage::building", "stage::ready"]);
      t.say("alice", `/convey approve ${t.plan()}`);
      await run.tick();
      assert.equal((t.hosted.merges ?? t.hosted.pulls)[0].title, "fix: #7 Slugs keep extra spaces as dashes");
      assert.deepEqual(t.labels(), ["bug", "conveyor:review", "stage::ready", "stage::review"]);
      assert.match(t.ours().at(-1)!, new RegExp(`^Conveyor opened a ${noun(kind)}: `));
      t.finish("merged");
      await run.tick();
      assert.deepEqual(t.labels(), ["bug", "stage::ready", "stage::ready-to-release"]);
      assert.equal(t.issue.state, "closed");

      const comments = t.ours().length;
      const events = (await run.events()).length;
      const again = t.start();
      await again.tick();
      assert.equal(t.ours().length, comments);
      assert.equal((await again.events()).length, events);
      assert.equal((await again.events()).filter((e) => e.type === "ticket.settled").length, 1);
      const calls = t.model.calls.length;
      assert.equal((await replay(run.engine, (await run.runs())[0]!.runId)).difference, null);
      assert.equal(t.model.calls.length, calls, "replay called the model");
    });

    test("without close-on-merge the issue stays open; a close unmerged takes conveyor:review off and no merge label on", async () => {
      const kept = await played(kind, {}, ["alice"], undefined, settings(false));
      kept.issue.labels.push("stage::triage");
      const run = kept.start();
      await run.tick();
      assert.deepEqual(kept.labels(), ["conveyor:approval", "stage::building"]);
      kept.say("alice", `/convey approve ${kept.plan()}`);
      await run.tick();
      kept.finish("merged");
      await run.tick();
      assert.notEqual(kept.issue.state, "closed");
      assert.deepEqual(kept.labels(), ["stage::ready-to-release"]);

      const closed = await played(kind, {}, ["alice"], undefined, settings(true));
      const second = closed.start();
      await second.tick();
      closed.say("alice", `/convey approve ${closed.plan()}`);
      await second.tick();
      closed.finish("closed");
      await second.tick();
      assert.deepEqual(closed.labels(), ["stage::review"]);
      assert.notEqual(closed.issue.state, "closed");
    });

    test("a cancelled run, and a run whose issue is closed, take stage::building off and leave a person's labels", async () => {
      for (const how of ["cancel", "close"]) {
        const t = await played(kind, {}, ["alice"], undefined, settings(false));
        t.issue.labels.push(...PERSONS);
        const run = t.start();
        await run.tick();
        assert.deepEqual(t.labels(), [...PERSONS, "conveyor:approval", "stage::building"].sort());
        if (how === "cancel") t.say("alice", "/convey cancel");
        else t.issue.state = "closed";
        await run.tick();
        assert.equal((await run.runs())[0]!.state, "cancelled");
        assert.deepEqual(t.labels(), PERSONS, how);
      }
    });

    test("a stopped run keeps stage::building until its issue is closed, and one put back afterwards stays", async () => {
      const t = await played(kind, {}, ["alice"], undefined, settings(false));
      t.issue.labels.push(...PERSONS);
      const run = t.start();
      for (const reason of ["one", "two", "three"]) {
        await run.tick();
        t.say("alice", `/convey reject ${reason}`);
      }
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "needs_person");
      assert.deepEqual(t.labels(), [...PERSONS, "conveyor:needs-person", "stage::building"].sort());
      t.issue.state = "closed";
      await run.tick();
      assert.deepEqual(t.labels(), [...PERSONS, "conveyor:needs-person"].sort());
      t.issue.labels.push("stage::building");
      await run.tick();
      assert.ok(t.labels().includes("stage::building"));
    });

    test("a ticket whose outcome was recorded before the label was removed is repaired once", async () => {
      const t = await played(kind, {}, ["alice"], undefined, "tracking: { closeOnMerge: true },");
      const run = t.start();
      await run.tick();
      t.say("alice", `/convey approve ${t.plan()}`);
      await run.tick();
      assert.deepEqual(t.labels(), ["conveyor:review"]);
      // What an earlier version left: the outcome is in the journal and the label is still on the issue.
      t.finish("merged");
      const [one] = await run.runs();
      await run.engine.store.append(one!.runId, { type: "change.outcome", payload: { state: "merged", peopleCommits: 0, revisions: 0, url: "x" } });
      await run.tick();
      assert.deepEqual(t.labels(), []);
      assert.equal(t.issue.state, "closed");
      // A person who reopens it afterwards is not overruled.
      t.issue.state = kind === "github" ? "open" : "opened";
      t.issue.labels.push("conveyor:review");
      await run.tick();
      assert.deepEqual(t.labels(), ["conveyor:review"]);
      assert.notEqual(t.issue.state, "closed");
    });
  });
}

test("a merge request is called one on GitLab and a pull request elsewhere; a GitLab issue is #n in the description", async () => {
  const t = await played("gitlab", {});
  const run = t.start();
  await run.tick();
  t.say("alice", `/convey approve ${t.plan()}`);
  await run.tick();
  assert.match(t.hosted.merges[0].description, /- Ticket: #7\n/);
  assert.doesNotMatch(t.hosted.merges[0].description, /GL-7/);
  const events = await run.events();
  assert.match(endText((await run.runs())[0]!, events), /^Conveyor opened a pull request: /);
  assert.match(endText((await run.runs())[0]!, events, "merge request"), /^Conveyor opened a merge request: /);
});

// Intent: FOUN-133's follow-up, "a stopped ticket's comment names the reason"; its report found four tickets told none.
test("the comment on a failed run's ticket names the step and its error", async () => {
  const t = await played("github", { before: (agent) => { if (agent === "planner") throw new Error("Claude Code failed: API Error: 400 prompt is too long"); } });
  const run = t.start();
  await run.tick();
  await run.tick();
  assert.equal((await run.runs())[0]!.state, "failed");
  assert.match(t.ours().at(-1)!, /^Conveyor's run failed\. Nothing was delivered\.\n\n\*\*What happened\*\*\n\n- The run stopped at "plan"\.\n- The error: Claude Code failed: API Error: 400 prompt is too long\n\n\*\*Possible fix\*\*\n\n- Read the run's events/);
});

// Intent: CNV-156 - a cause no rule knows is explained by the diagnoser, whose lines the comment shows; it is given redacted facts.
test("the comment on a run that failed for an unknown cause shows the diagnoser's lines", async () => {
  const diagnosis = { what: ["The model refused the plan's prompt as too long."], fix: ["Shorten the ticket, then retry the run."] };
  const token = `ghp_${"a1B2".repeat(9)}`;
  const t = await played("github", { diagnosis, before: (agent) => { if (agent === "planner") throw new Error(`Claude Code failed at /home/pat/x: ${token} prompt is too long`); } });
  const run = t.start();
  await run.tick();
  await run.tick();
  assert.equal((await run.runs())[0]!.state, "failed");
  assert.match(t.ours().at(-1)!, /^Conveyor's run failed\. Nothing was delivered\.\n\n\*\*What happened\*\*\n\n- The model refused the plan's prompt as too long\.\n\n\*\*Possible fix\*\*\n\n- Shorten the ticket, then retry the run\.\n/);
  assert.equal(t.model.diagnoses.length, 1);
  const { inputs } = t.model.diagnoses[0]!;
  assert.equal(inputs.step, "plan");
  assert.match(inputs.error, /Claude Code failed at …: \[redacted [^\]]+\] prompt is too long/);
  assert.match(inputs.reason, /"plan"/);
  assert.doesNotMatch(JSON.stringify(t.model.diagnoses), /\/home\/pat|ghp_/);
});

// Intent: CNV-155 - every failed or needs-person comment, of new work and of a revision, says what happened and a fix
// under its headline, and keeps the detail for agents. Hand-made events; no engine runs.
test("no failed or needs-person comment is only its headline, for new work or a revision", () => {
  const runId = "r-mytrack-0a1b2c";
  const events = (revise: object | undefined, ...raw: Partial<Event>[]): Event[] =>
    [{ type: "run.manifest", payload: { manifest: { project: "greeter", ticket: { id: "GH-7", title: "t", revise } } } }, ...raw]
      .map((e, i) => ({ runId, seq: i + 1, at: i + 1, step: null, attempt: null, payload: {}, ...e }) as Event);
  const gates = { type: "run.finished", payload: { state: "needs_person", reason: '"verify" still fails after 2 rounds', stopped: { step: "verify", output: { failures: ["test"], blocking: ["Keep the old name."] } } } } as const;
  const broke = [{ type: "step.finished", step: "implement", payload: { visit: 1, final: true, kind: "agent", status: "error", error: "Claude Code failed at /home/pat/x", errorClass: "engine" } },
    { type: "run.finished", payload: { state: "failed", reason: 'step "implement" could not run' } }] as const;
  for (const revise of [undefined, { round: 1 }]) {
    for (const [state, raw] of [["needs_person", [gates]], ["failed", broke]] as const) {
      const run = { runId, state, workflow: revise ? "revise-merge-request" : "careful-development" } as RunRow;
      const text = (revise ? reviseText : endText)(run, events(revise, ...raw));
      const people = text.split("<details>")[0]!;
      assert.match(people, /Nothing was (delivered|pushed)\.\n\n\*\*What happened\*\*\n\n- \S[^]*\n\n\*\*Possible fix\*\*\n\n- \S/, text);
      assert.doesNotMatch(text, /\/home\/pat/);
      if (state === "needs_person") assert.match(text, /<details>[^]*\nFailing gates: test\nBlocking: Keep the old name\.\nReason: "verify" still fails after 2 rounds\n/);
      else assert.match(people, /- The error: Claude Code failed at …/);
    }
  }
});

test("the validator checks a project's tracking settings, and the real projects pass", async () => {
  const loaded = await loadDefinitions(new URL("../../..", import.meta.url).pathname);
  assert.deepEqual(validate(loaded.definitions), []);
  const registry = loaded.definitions.projects.registry!;
  assert.equal(registry.tracking?.closeOnMerge, false);
  assert.equal(loaded.definitions.projects.seymour!.tracking?.closeOnMerge, true);
  const check = (tracking: unknown) => validate({ ...loaded.definitions, projects: { ...loaded.definitions.projects, registry: { ...registry, tracking: tracking as any } } }).join("\n");
  assert.match(check({ title: { pattern: "{type}: #{number}", types: {}, fallback: "chore" } }), /pattern must be a text with \{subject\}/);
  assert.match(check({ title: { pattern: "{kind} {subject}", types: {}, fallback: "chore" } }), /has \{kind\}/);
  assert.match(check({ title: { pattern: "{subject}", types: { bug: "Fix" }, fallback: "chore" } }), /lower-case type words/);
  assert.match(check({ labels: { merged: { add: ["x"] } } }), /no moment "merged"/);
  assert.match(check({ labels: { start: { add: "x" } } }), /tracking.labels.start is/);
  assert.match(check({ closeOnMerge: "yes" }), /true or false/);
  assert.match(check({ close: true }), /no setting "close"/);
});
