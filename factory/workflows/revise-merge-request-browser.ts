// The revising workflows with the browser step between verify and review. The pictures of a revision are of the pages
// the first run looked at, compared with the commit the change request was first made on, and are posted in the
// ticket comment that tells how the revision ended.
import { agent, withBrowser } from "@conveyor/kernel";
import { fixer } from "../agents/agents.ts";
import { Change } from "./ticket-to-merge-request.ts";
import { reviseMergeRequest, reviseWithMerge } from "./revise-merge-request.ts";

const options = { reads: ["revise"], fix: agent(fixer, { in: ["revise", "browse"], out: Change, retries: 2, backoff: "30s" }) };

export const reviseMergeRequestBrowser = withBrowser(reviseMergeRequest, "revise-merge-request-browser", { ...options, title: "Revise merge request, with browser" });
export const reviseWithMergeBrowser = withBrowser(reviseWithMerge, "revise-and-merge-base-browser", { ...options, title: "Revise merge request on the merged base, with browser" });
