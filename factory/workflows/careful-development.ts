// Careful development: the workflow that always waits for a person to approve the plan before anything is built.
// The engine does snapshot, provision, setup and teardown
// around every run and records each in the journal; the steps here are the rest.
// Dependencies are installed by the environment's setup: a step has no network.
import { agent, branch, deliver, gate, human, loop, MissingPackages, projectGates, settle, TooBig, update, workflow, type Json, type Schema } from "@conveyor/kernel";
import { fixer, implementer, mender, planner, refiner, replanner, reviewer } from "../agents/agents.ts";

const text = { type: "string" };
const texts = { type: "array", items: text };
const object = (properties: { [name: string]: Json }, required = Object.keys(properties)): Schema =>
  ({ type: "object", required, properties, additionalProperties: false });

// `pages` are paths below the app, at most 4 are looked at; a project with no browser step ignores both lists.
export const Pages = { type: "array", items: object({ address: text, name: text, signIn: { type: "boolean" } }) };
// Files that hold made-up data where real data was asked for: a step has no network, so it can capture none. Every agent that
// writes or reviews must answer, with an empty list when there is none, and the change request names each file.
export const MadeUp = { type: "array", items: object({ file: text, stands_for: text, capture: text }) };
// An agent whose result may hold `too_big` is told the project's change-size limit, and ends the run with it when the
// whole ticket cannot fit. A plan that names packages no lockfile holds ends the run before anything is built.
export const Plan = object(
  {
    summary: text, steps: texts, files: texts, risks: texts, needs_input: { type: "boolean" }, question: text, points: texts, pages: Pages,
    too_big: TooBig, missing_packages: MissingPackages,
  },
  ["summary", "steps", "files", "risks", "needs_input"],
);
// The implementer may correct `pages`, never the plan's acceptance points.
export const Change = object({ summary: text, tests_added: texts, notes: texts, made_up: MadeUp, pages: Pages, too_big: TooBig }, ["summary", "tests_added", "notes", "made_up"]);
export const Review = object({ blocking: texts, notes: texts, made_up: MadeUp });

// A fix on a merge of the target branch ends no run: it has no `too_big`, and an oversize change fails the check.
const Mend = object({ summary: text, tests_added: texts, notes: texts, made_up: MadeUp });

export default workflow("careful-development", {
  title: "Careful development",
  steps: {
    baseline: gate(projectGates, { record: "baseline", timeout: "30m" }),
    // A model that is briefly overloaded, a network blip or a failed push passes by itself: those errors, and only those,
    // are tried again, twice, with a fixed wait. A usage limit parks the run instead; see the README.
    plan: agent(planner, { out: Plan, retries: 2, backoff: "30s" }),
    // A plan that asks a question waits for the answer, then is made again with it.
    clarify: human("{{ticket.id}}, {{ticket.title}}: Conveyor needs an answer.\n{{plan.question}}", { choices: ["answer"], timeout: "7d" }),
    refine: agent(refiner, { in: ["plan", "clarify"], out: Plan, revises: "plan", retries: 2, backoff: "30s" }),
    // The human gate: the plan is approved first, and a person reviews the merge request.
    approve: human(
      "Approve the plan for {{ticket.id}}, {{ticket.title}}?\n{{plan.summary}}\nSteps: {{plan.steps}}\nRisks: {{plan.risks}}\n{{browsing.text}}Protected files this plan lists: {{protected.files}}\nFailing before this change, with no test report to tell old failures from new ones: {{baseline.unchecked}}",
      { timeout: "7d" },
    ),
    // A rejected plan is made again from the reason; later steps read the newest plan as "plan".
    replan: agent(replanner, { in: ["plan", "approve"], out: Plan, revises: "plan", retries: 2, backoff: "30s" }),
    // The change touches a protected file the plan did not list: a person is asked, and no fix round is spent. A yes allows
    // exactly those files; a no sends the failure to the fixer, which undoes that part.
    protect: human("{{ticket.id}}, {{ticket.title}}: the change touches protected files the plan did not list: {{verify.askProtected}}\nAllow them?", { timeout: "7d" }),
    protectCheck: human("{{ticket.id}}, {{ticket.title}}: after the fixes the change touches protected files the plan did not list: {{recheck.askProtected}}\nAllow them?", { timeout: "7d" }),
    // Out of turns, the work goes on from its files in a new session, at most 2 times.
    implement: agent(implementer, { in: ["plan"], out: Change, continues: 2, retries: 2, backoff: "30s" }),
    verify: gate(projectGates, { timeout: "30m" }),
    fix: agent(fixer, { in: ["plan", "verify"], out: Change, retries: 2, backoff: "30s" }),
    review: agent(reviewer, { in: ["diff", "rework.made_up?"], out: Review, retries: 2, backoff: "30s" }),
    // A blocking finding gets one fix, and the gates run again on what it left.
    rework: agent(fixer, { in: ["plan", "review"], out: Change, retries: 2, backoff: "30s" }),
    recheck: gate(projectGates, { timeout: "30m" }),
    // The newest target branch is merged in before the delivery, so that the change request opens fitting it.
    update: update({ timeout: "5m", retries: 2, backoff: "30s" }),
    remerged: gate(projectGates, { timeout: "30m" }),
    mend: agent(mender, { in: ["plan", "update", "remerged?", "rereview?"], out: Mend, continues: 2, retries: 2, backoff: "30s" }),
    rereview: agent(reviewer, { in: ["diff", "rework.made_up?"], out: Review, retries: 2, backoff: "30s" }),
    // The fixers are read for the made-up data they list.
    deliver: deliver({ in: ["plan", "implement", "fix?", "review", "rework?", "mend?", "rereview?"], timeout: "5m", retries: 2, backoff: "30s" }),
  },
  flow: [
    "baseline",
    "plan",
    branch("plan.needs_input", { true: ["clarify", "refine"], false: [] }),
    // A rejection goes back to the planner with its reason, at most 2 times; then a person is needed.
    loop("approve", { onFail: "replan", max: 2, until: { field: "approve.choice", op: "eq", value: "approve" } }),
    "implement",
    loop("verify", { onFail: "fix", max: 2, asks: [{ gate: "verify", step: "protect", when: { field: "verify.askProtected", op: "notEmpty" } }] }),
    loop("review", {
      onFail: ["rework", "recheck"], max: 1, until: { field: "review.blocking", op: "empty" },
      asks: [{ gate: "recheck", step: "protectCheck", when: { field: "recheck.askProtected", op: "notEmpty" } }],
    }),
    settle({ update: "update", check: "remerged", fix: "mend", review: "rereview", until: { field: "rereview.blocking", op: "empty" }, max: 2 }),
    "deliver",
  ],
});
