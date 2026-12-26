// The standard workflow. For now it is careful-development under its own id: it waits for a person to approve the plan.
// The schemas live in careful-development.ts and are exported from here too, for the workflows that build on them.
import { workflow } from "@conveyor/kernel";
import careful from "./careful-development.ts";

export { Change, MadeUp, Pages, Plan, Review } from "./careful-development.ts";

export default workflow("ticket-to-merge-request", { title: "Ticket to merge request", steps: careful.steps, flow: careful.flow });
