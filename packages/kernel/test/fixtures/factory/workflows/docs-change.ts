import { branch, command, extend, human, stop } from "@conveyor/kernel";
import fixAndTest from "./fix-and-test.ts";

const trimmed = extend("docs-change", fixAndTest, {
  remove: ["baseline"],
  insert: [{ id: "approve", after: "verify", step: human("Publish the change for {{ticket.title}}?", { timeout: "7d" }) }],
  replace: { setup: command("git --version", { timeout: "1m" }) },
});

export default {
  ...trimmed,
  steps: { ...trimmed.steps, publish: command("git log --oneline", { timeout: "1m" }) },
  flow: [...trimmed.flow, branch("approve.choice", { approve: ["publish"], reject: [stop("cancelled")] })],
};
