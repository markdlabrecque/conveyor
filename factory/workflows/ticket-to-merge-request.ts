// The standard workflow. The engine does snapshot, provision, setup and teardown
// around every run and records each in the journal; the steps here are the rest.
// Dependencies are installed by the environment's setup: a step has no network.
import { agent, branch, deliver, gate, human, loop, projectGates, workflow, type Json, type Schema } from "@foundry/kernel";
import { fixer, implementer, planner, refiner, replanner, reviewer } from "../agents/agents.ts";

const text = { type: "string" };
const texts = { type: "array", items: text };
const object = (properties: { [name: string]: Json }, required = Object.keys(properties)): Schema =>
  ({ type: "object", required, properties, additionalProperties: false });

export const Plan = object(
  { summary: text, steps: texts, files: texts, risks: texts, needs_input: { type: "boolean" }, question: text },
  ["summary", "steps", "files", "risks", "needs_input"],
);
export const Change = object({ summary: text, tests_added: texts, notes: texts });
export const Review = object({ blocking: texts, notes: texts });

export default workflow("ticket-to-merge-request", {
  steps: {
    baseline: gate(projectGates, { record: "baseline", timeout: "10m" }),
    // A model that is briefly overloaded, a network blip or a failed push passes by itself: those errors, and only those,
    // are tried again, twice, with a fixed wait. A usage limit parks the run instead; see the README.
    plan: agent(planner, { out: Plan, retries: 2, backoff: "30s" }),
    // A plan that asks a question waits for the answer, then is made again with it.
    clarify: human("{{ticket.id}}, {{ticket.title}}: Foundry needs an answer.\n{{plan.question}}", { choices: ["answer"], timeout: "7d" }),
    refine: agent(refiner, { in: ["plan", "clarify"], out: Plan, revises: "plan", retries: 2, backoff: "30s" }),
    // The human gate: the plan is approved first, and a person reviews the merge request.
    approve: human(
      "Approve the plan for {{ticket.id}}, {{ticket.title}}?\n{{plan.summary}}\nSteps: {{plan.steps}}\nRisks: {{plan.risks}}\nFailing before this change, with no test report to tell old failures from new ones: {{baseline.unchecked}}",
      { timeout: "7d" },
    ),
    // A rejected plan is made again from the reason; later steps read the newest plan as "plan".
    replan: agent(replanner, { in: ["plan", "approve"], out: Plan, revises: "plan", retries: 2, backoff: "30s" }),
    implement: agent(implementer, { in: ["plan"], out: Change, retries: 2, backoff: "30s" }),
    verify: gate(projectGates, { timeout: "10m" }),
    fix: agent(fixer, { in: ["plan", "verify"], out: Change, retries: 2, backoff: "30s" }),
    review: agent(reviewer, { in: ["diff"], out: Review, retries: 2, backoff: "30s" }),
    // A blocking finding gets one fix, and the gates run again on what it left.
    rework: agent(fixer, { in: ["plan", "review"], out: Change, retries: 2, backoff: "30s" }),
    recheck: gate(projectGates, { timeout: "10m" }),
    deliver: deliver({ in: ["plan", "implement", "review"], timeout: "5m", retries: 2, backoff: "30s" }),
  },
  flow: [
    "baseline",
    "plan",
    branch("plan.needs_input", { true: ["clarify", "refine"], false: [] }),
    // A rejection goes back to the planner with its reason, at most 2 times; then a person is needed.
    loop("approve", { onFail: "replan", max: 2, until: { field: "approve.choice", op: "eq", value: "approve" } }),
    "implement",
    loop("verify", { onFail: "fix", max: 2 }),
    loop("review", { onFail: ["rework", "recheck"], max: 1, until: { field: "review.blocking", op: "empty" } }),
    "deliver",
  ],
});
