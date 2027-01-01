// Intent: CNV-17. "Merge only after the run's gates pass and the PR has no conflicts", "into the project's base branch
// only", on GitHub and GitLab. A request the forge calls unmergeable is left open with a reason, and the merge endpoint
// is never called for it. CNV-191: a pull request GitHub calls blocked gets GitHub's auto-merge instead, and a revision
// turns it off. The answers below are hand-written stand-ins of the forges' JSON, not answers from GitHub or GitLab.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import type { ChangeRequest } from "@conveyor/kernel";
import { GitHubForge } from "../src/github.ts";
import { GitLabForge } from "../src/gitlab.ts";

type Answer = { status?: number; body: unknown };
/** A server that answers each route, with a list's answers in turn (its last again once used up), and records every request. */
async function serve(routes: { [route: string]: Answer | Answer[] }) {
  const used = new Map<string, number>();
  const calls: { route: string; body: any }[] = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const route = `${request.method} ${decodeURIComponent(request.url!.split("?")[0]!)}`;
      calls.push({ route, body: text ? JSON.parse(text) : null });
      const given = routes[route] ?? { status: 404, body: { message: "Not Found" } };
      const n = used.get(route) ?? 0;
      used.set(route, n + 1);
      const answer = Array.isArray(given) ? given[Math.min(n, given.length - 1)]! : given;
      response.writeHead(answer.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, calls, close: () => server.close() };
}

const change: ChangeRequest = { url: "u", id: "7", branch: "conveyor/t-1", base: "develop", title: "t", body: "", key: "k" };
const options = { base: "develop", method: "squash" as const, headSha: "abc123" };

const pull = (over: object) => ({
  number: 7, html_url: "u", title: "t", body: "", head: { ref: "conveyor/t-1", sha: "abc123" }, base: { ref: "develop" },
  state: "open", merged_at: null, mergeable: true, mergeable_state: "clean", node_id: "PR_7", ...over,
});

async function github(pullOver: object | object[], merge: Answer = { body: { merged: true, message: "Pull Request successfully merged" } }, graphql: Answer = { body: { data: {} } }, method: "squash" | "merge" = "squash") {
  const gets = (Array.isArray(pullOver) ? pullOver : [pullOver]).map((over) => ({ body: pull(over) }));
  const hub = await serve({ "GET /repos/o/r/pulls/7": gets, "PUT /repos/o/r/pulls/7/merge": merge, "POST /graphql": graphql });
  try {
    const result = await new GitHubForge({ repository: "o/r", token: "t", api: hub.url }).merge(change, { ...options, method });
    return { result, merges: hub.calls.filter((c) => c.route.startsWith("PUT")), graphql: hub.calls.filter((c) => c.route === "POST /graphql").map((c) => c.body) };
  } finally { hub.close(); }
}

test("GitHub: a mergeable, clean pull request is squash-merged at the delivered commit", async () => {
  const { result, merges } = await github({});
  assert.deepEqual(result, { merged: true });
  assert.deepEqual(merges.map((m) => m.body), [{ merge_method: "squash", sha: "abc123" }]);
});

test("GitHub: a pull request with conflicts is left open and the merge endpoint is not called", async () => {
  for (const over of [{ mergeable_state: "dirty" }, { mergeable: false }]) {
    const { result, merges } = await github(over);
    assert.equal(result.merged, false);
    assert.match((result as { reason: string }).reason, /conflicts/);
    assert.equal(merges.length, 0);
  }
});

test("GitHub: a pull request into another branch than the base is refused", async () => {
  const { result, merges } = await github({ base: { ref: "main" } });
  assert.deepEqual(result, { merged: false, reason: "the pull request targets main, not develop" });
  assert.equal(merges.length, 0);
});

test("GitHub: a 405 from the merge endpoint becomes a reason, quoting GitHub", async () => {
  const { result, merges } = await github({}, { status: 405, body: { message: "Required status check \"ci\" is expected." } });
  assert.equal(merges.length, 1);
  assert.equal(result.merged, false);
  assert.match((result as { reason: string }).reason, /405 Required status check "ci" is expected\./);
});

test("GitHub: a blocked pull request gets auto-merge with the project's method at the delivered commit, and is not merged", async () => {
  const squash = await github({ mergeable_state: "blocked" });
  assert.deepEqual(squash.result, { merged: false, queued: true });
  assert.equal(squash.merges.length, 0);
  assert.equal(squash.graphql.length, 1);
  assert.match(squash.graphql[0].query, /enablePullRequestAutoMerge/);
  assert.deepEqual(squash.graphql[0].variables, { input: { pullRequestId: "PR_7", mergeMethod: "SQUASH", expectedHeadOid: "abc123" } });
  const merge = await github({ mergeable_state: "blocked" }, undefined, undefined, "merge");
  assert.equal(merge.graphql[0].variables.input.mergeMethod, "MERGE");
});

test("GitHub: checks that are pending or failing but not required do not hold the merge", async () => {
  const { result, merges, graphql } = await github({ mergeable_state: "unstable" });
  assert.deepEqual(result, { merged: true });
  assert.equal(merges.length, 1);
  assert.equal(graphql.length, 0);
});

test("GitHub: behind, draft, unknown and dirty stay left open, with neither auto-merge nor a merge", async () => {
  for (const state of ["behind", "draft", "unknown", "dirty"]) {
    const { result, merges, graphql } = await github({ mergeable_state: state });
    assert.equal(result.merged, false);
    assert.ok("reason" in result);
    assert.equal(merges.length + graphql.length, 0);
  }
});

test("GitHub: a refused auto-merge leaves the pull request open with GitHub's reason", async () => {
  const refusal = { body: { errors: [{ message: "Auto merge is not allowed for this repository" }] } };
  const { result, merges } = await github([{ mergeable_state: "blocked" }, { mergeable_state: "blocked" }], undefined, refusal);
  assert.deepEqual(result, { merged: false, reason: "GitHub did not turn on auto-merge: Auto merge is not allowed for this repository" });
  assert.equal(merges.length, 0);
});

test("GitHub: after a refusal, a pull request GitHub will now merge is merged at once", async () => {
  const refusal = { body: { errors: [{ message: "Pull request is in clean status" }] } };
  const { result, merges } = await github([{ mergeable_state: "blocked" }, { mergeable_state: "clean" }], undefined, refusal);
  assert.deepEqual(result, { merged: true });
  assert.deepEqual(merges.map((m) => m.body), [{ merge_method: "squash", sha: "abc123" }]);
});

test("GitHub: auto-merge that is already on counts as turned on", async () => {
  const refusal = { body: { errors: [{ message: "Pull request auto merge is already enabled" }] } };
  const { result, merges } = await github({ mergeable_state: "blocked" }, undefined, refusal);
  assert.deepEqual(result, { merged: false, queued: true });
  assert.equal(merges.length, 0);
});

test("GitHub: stopAutoMerge turns auto-merge off only when it is on", async () => {
  for (const [autoMerge, was] of [[{ merge_method: "squash" }, true], [null, false]] as const) {
    const hub = await serve({ "GET /repos/o/r/pulls/7": { body: pull({ auto_merge: autoMerge }) }, "POST /graphql": { body: { data: {} } } });
    try {
      assert.equal(await new GitHubForge({ repository: "o/r", token: "t", api: hub.url }).stopAutoMerge(change), was);
      const sent = hub.calls.filter((c) => c.route === "POST /graphql").map((c) => c.body);
      assert.equal(sent.length, was ? 1 : 0);
      if (was) {
        assert.match(sent[0].query, /disablePullRequestAutoMerge/);
        assert.deepEqual(sent[0].variables, { input: { pullRequestId: "PR_7" } });
      }
    } finally { hub.close(); }
  }
});

const mr = (over: object) => ({
  iid: 7, web_url: "u", title: "t", description: "", source_branch: "conveyor/t-1", target_branch: "develop", state: "opened",
  sha: "abc123", has_conflicts: false, detailed_merge_status: "mergeable", ...over,
});

async function gitlab(mrOver: object, merge: Answer = { body: mr({ state: "merged" }) }) {
  const base = "/api/v4/projects/team/sub/pilot/merge_requests/7";
  const lab = await serve({ [`GET ${base}`]: { body: mr(mrOver) }, [`PUT ${base}/merge`]: merge });
  try {
    const result = await new GitLabForge({ repository: "team/sub/pilot", token: "t", server: lab.url }).merge(change, options);
    return { result, merges: lab.calls.filter((c) => c.route.startsWith("PUT")) };
  } finally { lab.close(); }
}

test("GitLab: a mergeable merge request is merged with squash at the delivered commit", async () => {
  const { result, merges } = await gitlab({});
  assert.deepEqual(result, { merged: true });
  assert.deepEqual(merges.map((m) => m.body), [{ sha: "abc123", squash: true }]);
});

test("GitLab: a running pipeline merges when it succeeds", async () => {
  const { merges } = await gitlab({ detailed_merge_status: "ci_still_running" });
  assert.deepEqual(merges.map((m) => m.body), [{ sha: "abc123", squash: true, merge_when_pipeline_succeeds: true }]);
});

test("GitLab: a merge request with conflicts is left open and the merge endpoint is not called", async () => {
  const { result, merges } = await gitlab({ has_conflicts: true, detailed_merge_status: "conflict" });
  assert.deepEqual(result, { merged: false, reason: "the merge request has conflicts" });
  assert.equal(merges.length, 0);
});

test("GitLab: a merge request into another branch than the base is refused", async () => {
  const { result, merges } = await gitlab({ target_branch: "main" });
  assert.deepEqual(result, { merged: false, reason: "the merge request targets main, not develop" });
  assert.equal(merges.length, 0);
});

test("GitLab: a 406 from the merge endpoint becomes a reason", async () => {
  const { result } = await gitlab({}, { status: 406, body: { message: "Branch cannot be merged" } });
  assert.equal(result.merged, false);
  assert.match((result as { reason: string }).reason, /406 Branch cannot be merged/);
});
