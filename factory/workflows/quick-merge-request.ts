// The quick-and-dirty workflow, for small, low-risk tickets: the careful default without plan approval, review, browser
// or the update before delivery, and one fix round. A project offers it in `workflows` and picks it by a ticket label.
import { agent, branch, deliver, gate, human, loop, projectGates, workflow } from "@conveyor/kernel";
import { fixer, implementer, planner, refiner } from "../agents/agents.ts";
import { Change, Plan } from "./ticket-to-merge-request.ts";

export default workflow("quick-merge-request", {
  title: "Quick merge request",
  steps: {
    baseline: gate(projectGates, { record: "baseline", timeout: "30m" }),
    plan: agent(planner, { out: Plan, retries: 2, backoff: "30s" }),
    // A question still waits for its answer: a quick run never guesses one.
    clarify: human("{{ticket.id}}, {{ticket.title}}: Conveyor needs an answer.\n{{plan.question}}", { choices: ["answer"], timeout: "7d" }),
    refine: agent(refiner, { in: ["plan", "clarify"], out: Plan, revises: "plan", retries: 2, backoff: "30s" }),
    // With no plan approval, a protected file is only caught here, when the gate asks.
    protect: human("{{ticket.id}}, {{ticket.title}}: the change touches protected files the plan did not list: {{verify.askProtected}}\nAllow them?", { timeout: "7d" }),
    implement: agent(implementer, { in: ["plan"], out: Change, continues: 2, retries: 2, backoff: "30s" }),
    verify: gate(projectGates, { timeout: "30m" }),
    fix: agent(fixer, { in: ["plan", "verify"], out: Change, retries: 2, backoff: "30s" }),
    deliver: deliver({ in: ["plan", "implement", "fix?"], timeout: "5m", retries: 2, backoff: "30s" }),
  },
  flow: [
    "baseline",
    "plan",
    branch("plan.needs_input", { true: ["clarify", "refine"], false: [] }),
    "implement",
    loop("verify", { onFail: "fix", max: 1, asks: [{ gate: "verify", step: "protect", when: { field: "verify.askProtected", op: "notEmpty" } }] }),
    "deliver",
  ],
});
