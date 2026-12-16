// The standard workflow with the browser step between verify and review: the old and the new version of the app are
// photographed, and a new version that does not start goes to the fixer, up to 2 rounds, as a failed gate does. After
// a review's rework the step runs again, with the same rounds; its newest result is what the delivery shows.
import { agent, deliver, withBrowser, workflow } from "@foundry/kernel";
import { fixer } from "../agents/agents.ts";
import base, { Change } from "./ticket-to-merge-request.ts";

const browsing = withBrowser(base, "ticket-to-merge-request-browser", {
  reads: ["plan", "implement"],
  fix: agent(fixer, { in: ["plan", "browse"], out: Change, retries: 2, backoff: "30s" }),
});

export default workflow("ticket-to-merge-request-browser", {
  steps: { ...browsing.steps, deliver: deliver({ in: [...(base.steps.deliver as { in: string[] }).in, "browse"], timeout: "5m", retries: 2, backoff: "30s" }) },
  flow: browsing.flow,
});
