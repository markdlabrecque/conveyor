import { agent, deliver, gate, loop, projectGates, workflow } from "@conveyor/kernel";
import { implementer, planner, reviewer } from "../agents/agents.ts";

const Plan = { type: "object", required: ["summary"], properties: { summary: { type: "string" } } };
const Change = { type: "object", required: ["summary"], properties: { summary: { type: "string" } } };
const Review = { type: "object", required: ["blocking"], properties: { blocking: { type: "array", items: { type: "string" } } } };

export default workflow("agent-change", {
  title: "Agent change",
  steps: {
    plan: agent(planner, { out: Plan }),
    implement: agent(implementer, { in: ["plan"], out: Change }),
    verify: gate(projectGates, { timeout: "2m" }),
    fix: agent(implementer, { in: ["plan", "verify"], out: Change }),
    review: agent(reviewer, { in: ["plan"], out: Review }),
    rework: agent(implementer, { in: ["review"], out: Change }),
    deliver: deliver({ in: ["plan", "verify"], timeout: "5m" }),
  },
  flow: [
    "plan", "implement",
    loop("verify", { onFail: "fix", max: 2 }),
    loop("review", { onFail: "rework", max: 1, until: { field: "review.blocking", op: "empty" } }),
    "deliver",
  ],
});
