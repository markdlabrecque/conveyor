// Intent: the third plan's piece 1: the branches the newest merged change requests went into are read from the
// forge, on GitHub and GitLab, and a change request that was closed unmerged is not one of them. Both forges are played.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { GitHubForge, GitLabForge } from "@conveyor/trackers";
import { standIn as githubStandIn } from "./github-stand-in.ts";
import { standIn as gitlabStandIn } from "./gitlab-stand-in.ts";
import { box } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

test("GitHub: the bases of merged pull requests, newest first, without the closed unmerged one", async (t) => {
  const made = box();
  const github = await githubStandIn(made.base);
  t.after(github.close);
  const pull = (number: number, base: string, state: "open" | "closed", merged: boolean) =>
    github.pulls.push({ number, title: `t${number}`, body: "", head: `h${number}`, base, state, merged, comments: [], threads: [] });
  pull(1, "main", "closed", true);
  pull(2, "develop", "closed", true);
  pull(3, "main", "closed", false);
  pull(4, "develop", "open", false);
  pull(5, "develop", "closed", true);
  assert.deepEqual(await new GitHubForge(github.options).recentMergedBases(14), ["develop", "develop", "main"]);
  assert.deepEqual(await new GitHubForge(github.options).recentMergedBases(2), ["develop", "develop"]);
});

test("GitLab: the target branches of merged merge requests, newest first", async (t) => {
  const made = box();
  const gitlab = await gitlabStandIn(made.base);
  t.after(gitlab.close);
  const merge = (iid: number, target: string, state: "opened" | "closed" | "merged") =>
    gitlab.merges.push({ iid, title: `t${iid}`, description: "", source_branch: `s${iid}`, target_branch: target, state, notes: [], discussions: [] });
  merge(1, "main", "merged");
  merge(2, "develop", "merged");
  merge(3, "develop", "closed");
  merge(4, "develop", "merged");
  assert.deepEqual(await new GitLabForge(gitlab.options).recentMergedBases(14), ["develop", "develop", "main"]);
});
