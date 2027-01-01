// Intent: CNV-17. A project that opted in has its change request merged after delivery, only when the run's gates passed,
// only into its branch and never into main; otherwise, and when the forge refuses or fails, the request stays open, the
// delivery stands, and `merged` says why.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ChangeRequest, DeliveryRequest, Forge, Json, MergeResult, Project } from "@conveyor/kernel";
import { gatesPassed, TicketDeliverer } from "../src/deliver.ts";

const PASSED = { checks: { baseline: { results: [{ name: "test", exitCode: 1 }], preexisting: [] }, verify: { results: [{ name: "test", exitCode: 0 }], preexisting: [] } } };

test("gates pass when every gate's latest run passed, some gate ran, and the change fits", () => {
  assert.equal(gatesPassed(PASSED as never), true);
  assert.equal(gatesPassed({ checks: {} }), false);
  assert.equal(gatesPassed({ ...PASSED, unfit: { branch: "develop", conflicts: [] } } as never), false);
  const failing = { checks: { verify: { results: [{ name: "test", exitCode: 0 }], preexisting: [] }, recheck: { results: [{ name: "test", exitCode: 1 }], preexisting: [] } } };
  assert.equal(gatesPassed(failing as never), false);
});

function repository(): { dir: string; base: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), "deliver-merge-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "--quiet");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", "-A"); git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "two\n");
  git("commit", "--quiet", "-am", "change");
  return { dir, base, head: git("rev-parse", "HEAD") };
}

/** A forge that holds what it was given, and answers a merge with `answer`. */
function stub(answer: () => Promise<MergeResult>) {
  const merges: { change: ChangeRequest; options: { base: string; method: string; headSha?: string } }[] = [];
  let pushed = "";
  const forge: Forge = {
    pushBranch: async (push) => { pushed = push.commit; },
    findChangeRequest: async () => null,
    openChangeRequest: async (r) => ({ ...r, url: "https://forge/pr/1", id: "1", base: r.base ?? "main" }),
    fetchBranch: async () => null,
    merge: async (change, options) => { merges.push({ change, options }); return answer(); },
  };
  return { forge, merges, pushed: () => pushed };
}

async function deliver(project: Partial<Project>, input: { [k: string]: Json } = PASSED as never, answer: () => Promise<MergeResult> = async () => ({ merged: true })) {
  const repo = repository();
  const made = stub(answer);
  const full = { type: "project", id: "conveyor", repo: repo.dir, environment: "node-24", gates: [], workflow: "w", branch: "develop", ...project } as Project;
  const request = {
    runId: "r-1", key: "k-1", signal: new AbortController().signal, traceparent: "", workspace: { repository: repo.dir } as never,
    input, ticket: { id: "CNV-1", title: "Do it", body: "", comments: [], labels: [], priority: 3 }, project: full,
    baseCommit: repo.base, head: repo.head, picture: async () => Buffer.alloc(0),
  } as DeliveryRequest;
  const delivery = await new TicketDeliverer(() => made.forge).deliver(request);
  return { delivery, merges: made.merges, pushed: made.pushed() };
}

test("no merge is tried when the project has not opted in", async () => {
  for (const project of [{}, { merge: { enabled: false } }]) {
    const { delivery, merges } = await deliver(project);
    assert.equal(merges.length, 0);
    assert.equal(delivery.merged, undefined);
    assert.equal(delivery.url, "https://forge/pr/1");
  }
});

test("no merge is tried when a gate's latest run failed or the change does not fit", async () => {
  const failing = { checks: { verify: { results: [{ name: "test", exitCode: 2 }], preexisting: [] } } };
  for (const input of [failing, { ...PASSED, unfit: { branch: "develop", conflicts: ["a.txt"] } }]) {
    const { delivery, merges } = await deliver({ merge: { enabled: true } }, input as never);
    assert.equal(merges.length, 0);
    assert.equal(delivery.merged, "left open: the run's gates did not all pass");
  }
});

test("no merge is tried into main", async () => {
  const { delivery, merges } = await deliver({ branch: "main", merge: { enabled: true } });
  assert.equal(merges.length, 0);
  assert.match(delivery.merged!, /^left open: .*never into main/);
});

test("an opted-in project with passing gates is squash-merged into develop at the pushed commit", async () => {
  const { delivery, merges, pushed } = await deliver({ merge: { enabled: true } });
  assert.equal(merges.length, 1);
  assert.deepEqual(merges[0]!.options, { base: "develop", method: "squash", headSha: pushed });
  assert.equal(merges[0]!.change.base, "develop");
  assert.equal(delivery.merged, "merged into develop");
});

test("a refused or failed merge leaves the delivery as it was, and says why", async () => {
  const refused = await deliver({ merge: { enabled: true, method: "merge" } }, PASSED as never, async () => ({ merged: false, reason: "the pull request has conflicts" }) as never);
  assert.equal(refused.merges[0]!.options.method, "merge");
  assert.equal(refused.delivery.url, "https://forge/pr/1");
  assert.equal(refused.delivery.merged, "left open: the pull request has conflicts");
  const thrown = await deliver({ merge: { enabled: true } }, PASSED as never, async () => { throw new Error("GitHub PUT /merge: 500\nmore"); });
  assert.equal(thrown.delivery.url, "https://forge/pr/1");
  assert.equal(thrown.delivery.merged, "left open: GitHub PUT /merge: 500");
});

// CNV-191: a forge that merges later, once the required checks pass, is not said to have merged.
test("a merge the forge queued says it will merge when the required checks pass", async () => {
  const { delivery, merges } = await deliver({ merge: { enabled: true } }, PASSED as never, async () => ({ merged: false, queued: true }));
  assert.equal(merges.length, 1);
  assert.equal(delivery.url, "https://forge/pr/1");
  assert.equal(delivery.merged, "will merge into develop when its required checks pass");
});

test("a refused auto-merge leaves the request open with the forge's reason, and the delivery stands", async () => {
  const { delivery } = await deliver({ merge: { enabled: true } }, PASSED as never,
    async () => ({ merged: false, reason: "GitHub did not turn on auto-merge: Auto merge is not allowed for this repository" }));
  assert.equal(delivery.url, "https://forge/pr/1");
  assert.equal(delivery.merged, "left open: GitHub did not turn on auto-merge: Auto merge is not allowed for this repository");
});
