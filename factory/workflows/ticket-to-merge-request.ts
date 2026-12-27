// The standard workflow: careful-development's steps and flow, but it goes on without waiting unless Conveyor needs a person.
// The engine approves the plan itself at the first visit when the plan lists no protected files; protected files and a
// re-plan after a rejection still wait. A plan whose question was answered and that still has one asks again, at most 2
// more times, and then a person is needed.
// The schemas live in careful-development.ts and are exported from here too, for the workflows that build on them.
import { branch, loop, workflow, type FlowNode, type StepDef } from "@conveyor/kernel";
import careful from "./careful-development.ts";

export { Change, MadeUp, Pages, Plan, Review } from "./careful-development.ts";

const asks = (node: FlowNode) => typeof node === "object" && "branch" in node && node.branch.on === "plan.needs_input";

export default workflow("ticket-to-merge-request", {
  title: "Ticket to merge request",
  steps: { ...careful.steps, approve: { ...careful.steps.approve!, auto: "unprotected" } as StepDef },
  flow: careful.flow.map((node) => asks(node)
    ? branch("plan.needs_input", {
      true: ["clarify", loop("refine", { onFail: "clarify", max: 2, until: { field: "refine.needs_input", op: "eq", value: false } })],
      false: [],
    })
    : node),
});
