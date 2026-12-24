// Revises a change request that was delivered: the branch as it stands is the base, and the work is one more
// commit on it. The ticket's body holds what to revise from (the plan, the diff, review threads, failed
// checks), each marked as data. Delivery is a new commit on the same branch; nothing is overwritten.
// The second workflow merges the base branch in first. Intake starts it whenever the base branch has commits the change
// request lacks, conflicting or not, so that the agent and every gate work on the two together.
// The third has no agent: it merges a base branch that git merges cleanly, runs the gates on the two together and
// pushes the merge. A failing gate ends it with nothing pushed.
import { agent, command, deliver, gate, loop, projectGates, TooBig, workflow, type Json, type Schema } from "@conveyor/kernel";
import { fixer, reviewer, reviser } from "../agents/agents.ts";
import { MadeUp } from "./ticket-to-merge-request.ts";

const text = { type: "string" };
const texts = { type: "array", items: text };
const object = (properties: { [name: string]: Json }, required = Object.keys(properties)): Schema =>
  ({ type: "object", required, properties, additionalProperties: false });

const Change = object({ summary: text, tests_added: texts, notes: texts, made_up: MadeUp, too_big: TooBig }, ["summary", "tests_added", "notes", "made_up"]);
const Review = object({ blocking: texts, notes: texts, made_up: MadeUp });

const PULL = "git merge --no-commit --no-ff {{ticket.revise.merge}}";

const after = (merge: boolean) => ({
  // Conflicts are left in the files for the agent: the command succeeds when it merged, or stopped on conflicts.
  ...(merge ? {
    merge: command(`${PULL} || git ls-files --unmerged | grep -q .`, { timeout: "2m" }),
  } : {}),
  revise: agent(reviser, { in: merge ? ["merge"] : [], out: Change, continues: 2 }),
  verify: gate(projectGates, { timeout: "30m" }),
  fix: agent(fixer, { in: ["revise", "verify"], out: Change }),
  review: agent(reviewer, { in: ["diff", "rework.made_up?"], out: Review }),
  rework: agent(fixer, { in: ["revise", "review"], out: Change }),
  recheck: gate(projectGates, { timeout: "30m" }),
  deliver: deliver({ in: ["revise", "review"], timeout: "5m" }),
});

const flow = (merge: boolean) => [
  ...(merge ? ["merge"] : []),
  "revise",
  loop("verify", { onFail: "fix", max: 2 }),
  loop("review", { onFail: ["rework", "recheck"], max: 1, until: { field: "review.blocking", op: "empty" } }),
  "deliver",
];

export const reviseMergeRequest = workflow("revise-merge-request", { title: "Revise merge request", steps: after(false), flow: flow(false) });
export const reviseWithMerge = workflow("revise-and-merge-base", { title: "Revise merge request on the merged base", steps: after(true), flow: flow(true) });
export const catchUp = workflow("revise-catch-up", {
  title: "Catch up with the base branch",
  steps: {
    merge: command(PULL, { timeout: "2m" }),
    verify: gate(projectGates, { timeout: "30m" }),
    deliver: deliver({ timeout: "5m" }),
  },
  flow: ["merge", "verify", "deliver"],
});
