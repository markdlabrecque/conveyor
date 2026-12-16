// The standard workflow with the browser step between verify and review: the old and the new version of the app are
// photographed, and a new version that does not start goes to the fixer, up to 2 rounds, as a failed gate does. After
// a review's rework the step runs again; its newest result is what the delivery shows.
import { agent, browser, deliver, gate, loop, projectGates, workflow, type FlowNode } from "@foundry/kernel";
import { fixer } from "../agents/agents.ts";
import base, { Change } from "./ticket-to-merge-request.ts";

const reads = ["plan", "implement"];

export default workflow("ticket-to-merge-request-browser", {
  steps: {
    ...base.steps,
    browse: browser({ in: reads, timeout: "25m" }),
    fixBrowse: agent(fixer, { in: ["plan", "browse"], out: Change, retries: 2, backoff: "30s" }),
    recheckBrowse: gate(projectGates, { timeout: "10m" }),
    rebrowse: { ...browser({ in: reads, timeout: "25m", fix: false }), revises: "browse" },
    deliver: deliver({ in: [...(base.steps.deliver as { in: string[] }).in, "browse"], timeout: "5m", retries: 2, backoff: "30s" }),
  },
  flow: base.flow.flatMap((node: FlowNode): FlowNode[] => {
    if (typeof node === "object" && "loop" in node && node.loop.step === "verify") {
      return [node, loop("browse", { onFail: ["fixBrowse", "recheckBrowse"], max: 2, until: { field: "browse.broken", op: "eq", value: false } })];
    }
    if (typeof node === "object" && "loop" in node && node.loop.step === "review") {
      return [{ loop: { ...node.loop, onFail: [...node.loop.onFail, "rebrowse"] } }];
    }
    return [node];
  }),
});
