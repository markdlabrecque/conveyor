// The revising workflows with the browser step between verify and review. The pictures of a revision are of the pages
// the first run looked at, compared with the commit the change request was first made on, and are posted in the
// ticket comment that tells how the revision ended.
import { agent, browser, gate, loop, projectGates, workflow, type FlowNode, type Workflow } from "@foundry/kernel";
import { fixer } from "../agents/agents.ts";
import { Change } from "./ticket-to-merge-request.ts";
import { reviseMergeRequest, reviseWithMerge } from "./revise-merge-request.ts";

const withBrowser = (base: Workflow, id: string): Workflow => workflow(id, {
  steps: {
    ...base.steps,
    browse: browser({ in: ["revise"], timeout: "25m" }),
    fixBrowse: agent(fixer, { in: ["revise", "browse"], out: Change, retries: 2, backoff: "30s" }),
    recheckBrowse: gate(projectGates, { timeout: "10m" }),
    rebrowse: { ...browser({ in: ["revise"], timeout: "25m", fix: false }), revises: "browse" },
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

export const reviseMergeRequestBrowser = withBrowser(reviseMergeRequest, "revise-merge-request-browser");
export const reviseWithMergeBrowser = withBrowser(reviseWithMerge, "revise-and-merge-base-browser");
