// Intent: the first part of renaming Foundry to Conveyor - "Foundry's code accepts the name Conveyor beside
// Foundry everywhere a name is stored or read outside the code, while it still writes the old name", with "a run in
// progress whose ticket carries the other label set". The new comment word is /convey.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { join } from "node:path";
import { foreignCopy, GitHubTickets, readCommands, TicketDeliverer } from "@foundry/trackers";
import { standIn } from "./github-stand-in.ts";
import { played } from "./harness.ts";
import { box, commitAll, git, write } from "./support.ts";

/** What a version under the new name leaves on a ticket: the same labels, spelled its way. */
const relabel = (labels: string[]) => {
  for (const [i, label] of labels.entries()) labels[i] = label.replace(/^foundry:/, "conveyor:");
};

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("a run in progress whose ticket carries the other label set takes /convey approve and is delivered once", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      const plan = t.plan();
      relabel(t.issue.labels);
      assert.deepEqual(t.labels(), ["conveyor:approval"]);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting", "the run is not cancelled for its labels");

      // The product's name is not the comment word, and a mention of it is no command.
      t.say("alice", `/conveyor approve ${plan}`);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "waiting");

      t.say("alice", `/convey approve ${plan}`);
      await run.tick();
      assert.deepEqual((await run.runs()).map((r) => r.state), ["delivered"]);
      assert.equal(t.pulls(), 1);
      // Neither set's waiting label is left beside the new stage.
      assert.deepEqual(t.labels(), ["foundry:review"]);
      assert.deepEqual(run.warnings, []);
    });

    test("an issue labelled conveyor:ready starts one run, and the label goes", async () => {
      const t = await played(kind, {});
      t.issue.labels.splice(0, t.issue.labels.length, "conveyor:ready");
      const run = t.start();
      await run.tick();
      await run.tick();
      assert.deepEqual((await run.runs()).map((r) => r.state), ["waiting"]);
      assert.deepEqual(t.labels(), ["foundry:approval"]);
    });

    test("a comment already posted under the other name's hidden mark is not posted again", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      const { comments, notes } = t.issue as unknown as { comments?: { body: string }[]; notes?: { body: string }[] };
      const posted = (comments ?? notes)!;
      assert.equal(posted.length, 1);
      const key = /<!-- foundry-comment: (.+) -->/.exec(posted[0]!.body)![1]!;
      posted[0]!.body = posted[0]!.body.replaceAll("<!-- foundry-", "<!-- conveyor-");
      await t.source().comment(`${kind === "github" ? "GH" : "GL"}-7`, "Said once already.", key);
      assert.equal(posted.length, 1);
    });

    test("a conveyor:no-plan-review label an approver adds lets the plan go on without waiting", async () => {
      const t = await played(kind, {});
      t.label("alice", "conveyor:no-plan-review", Date.now() - 60_000);
      const run = t.start();
      await run.tick();
      await run.tick();
      assert.deepEqual((await run.runs()).map((r) => r.state), ["delivered"]);
      assert.deepEqual(t.labels(), ["conveyor:no-plan-review", "foundry:review"]);
    });

    test("a delivered change keeps its key under either mark, and the new name's commits are not a person's", async () => {
      const t = await played(kind, {});
      const run = t.start();
      await run.tick();
      t.say("alice", `/convey approve ${t.plan()}`);
      await run.tick();
      const { key } = (await t.forge().findChangeRequest(t.branch))!;
      assert.notEqual(key, "");
      const made = kind === "github" ? t.hosted.pulls[0] : t.hosted.merges[0];
      const field = kind === "github" ? "body" : "description";
      made[field] = made[field].replace("<!-- foundry-key:", "<!-- conveyor-key:");
      const renamed = (await t.forge().findChangeRequest(t.branch))!;
      assert.equal(renamed.key, key);
      assert.doesNotMatch(renamed.body, /-key:/);

      t.pushAs(t.branch, { "NOTES.md": "Made by the product itself.\n" }, "chore: notes", { name: "Conveyor", email: "conveyor@localhost" });
      t.finish("merged");
      await run.tick();
      const outcome = (await run.events()).find((e) => e.type === "change.outcome")!;
      assert.equal(outcome.payload.peopleCommits, 0);
    });

    test("a change request on the branch a version under the other name pushed starts no second run", async () => {
      const t = await played(kind, {});
      const branch = t.branch.replace(/^foundry\//, "conveyor/");
      git(join(t.made.base, "pilot.git"), "branch", branch, "main");
      t.openByHand(branch);
      const run = t.start();
      await run.tick();
      await run.tick();
      assert.equal((await run.runs()).length, 0);
      assert.equal(t.pulls(), 1);
      assert.deepEqual(t.labels(), ["foundry:review"]);
    });

    test("an issue delivered under the project's old ticket prefix and labelled ready again starts no second run", async () => {
      const t = await played(kind, {}, ["alice"], undefined, undefined, undefined, { project: { id: "conveyor", prefix: "CNV", otherPrefix: "FND" } });
      const branch = "foundry/fnd-7-slugs-keep-extra-spaces-as-dashes";
      git(join(t.made.base, "pilot.git"), "branch", branch, "main");
      t.openByHand(branch);
      const run = t.start();
      await run.tick();
      await run.tick();
      assert.equal((await run.runs()).length, 0);
      assert.equal(t.pulls(), 1);
      assert.match(t.ours().at(-1)!, /Not started: branch `foundry\/fnd-7-slugs-keep-extra-spaces-as-dashes` already has/);
    });
  });
}

// The approver's own token may be what posts the product's comments, so the mark and not the author tells them apart.
test("a comment carrying either name's mark is never read as an approver's command", () => {
  const written = (id: string, body: string) => ({ id, authorId: "11", author: "alice", body, createdAt: 2_000, edited: false });
  const given = readCommands([
    written("1", "/convey approve 0123456789\n<!-- conveyor-comment: r-1 -->"),
    written("2", "/convey approve 0123456789\n<!-- foundry-comment: r-1 -->"),
    written("3", "/convey reject Also cover tabs."),
  ], { approvers: new Set(["11"]), from: 1_000, used: new Set() });
  assert.deepEqual(given.map((g) => [g.comment.id, g.command]), [["3", { name: "reject", reason: "Also cover tabs." }]]);
});

test("a ticket stored with the id the project had under the other name is still its issue", async (t) => {
  const made = box();
  git(made.base, "clone", "--quiet", "--bare", made.repo, join(made.base, "pilot.git"));
  const hosted = await standIn(made.base);
  t.after(() => hosted.close());
  hosted.issue(7, "Slugs keep extra spaces as dashes", "slug() should trim.");
  const source = new GitHubTickets({ ...hosted.options, prefix: "CNV", otherPrefix: "FND" });
  assert.equal((await source.get("FND-7"))!.ticket.title, "Slugs keep extra spaces as dashes");
  assert.equal((await source.get("CNV-7"))!.ticket.title, "Slugs keep extra spaces as dashes");
  assert.equal(await source.get("XYZ-7"), null);
});

// A run interrupted during delivery asks for its change by its key, which starts with the product's name.
test("an opened change request is found by the key the run had under the other name, and by no other run's", async () => {
  const change = { url: "https://example.test/pull/3", branch: "foundry/gh-7-slugs", base: "main", title: "fix: slugs", body: "", key: "foundry:r-mxow8e7l-000000:publish:0" };
  const deliverer = new TicketDeliverer(() => ({ findChangeRequest: async (name: string) => (name === change.branch ? change : null) }) as never);
  const find = (key: string) => deliverer.find({ key, project: { id: "pilot" }, ticket: { id: "GH-7", title: "Slugs", branch: "conveyor/gh-7-slugs" } } as never);
  assert.equal((await find("conveyor:r-mxow8e7l-000000:publish:0"))!.url, "https://example.test/pull/3");
  assert.equal(await find("conveyor:r-mxow8e7l-ffffff:publish:0"), null);
});

// A resumed revision finds the commit it already pushed, by the trailer either name writes.
test("a pushed revision is found by a Conveyor-Key trailer and a key under either name", async () => {
  const made = box();
  const { repo } = made;
  const base = git(repo, "rev-parse", "HEAD").trim();
  write(repo, { "NOTES.md": "Revised.\n" });
  commitAll(repo, "fix: revise\n\nConveyor-Key: conveyor:r-mxow8e7l-000000:publish:0");
  git(repo, "update-ref", "refs/foundry/tip", "HEAD");
  const change = { url: "https://example.test/pull/3", branch: "conveyor/gh-7-slugs", base: "main", title: "fix: revise", body: "", key: "" };
  const forge = { fetchBranch: async (_: string, name: string) => (name === "main" ? null : "tip"), findChangeRequest: async () => change };
  const deliverer = new TicketDeliverer(() => forge as never);
  const found = await deliverer.find({
    key: "foundry:r-mxow8e7l-000000:publish:0", project: { id: "pilot" }, baseCommit: base, workspace: { repository: repo },
    ticket: { id: "GH-7", title: "Slugs", branch: "conveyor/gh-7-slugs", revise: { head: base, round: 0 } },
  } as never);
  assert.equal(found!.url, "https://example.test/pull/3");
});

test("a project copy marked under the new name is still the product's own", async () => {
  const { base } = box();
  const copy = join(base, "copy.git");
  git(base, "init", "--quiet", "--bare", copy);
  git(copy, "config", "conveyor.mirror", "acme/pilot");
  assert.equal(await foreignCopy(copy, "acme/pilot"), null);
  assert.match((await foreignCopy(copy, "acme/other"))!, /is not Foundry's copy of acme\/other/);
});
