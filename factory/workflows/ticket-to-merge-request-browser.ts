// Careful development (it always waits for plan approval) with the browser step between verify and review: the old and the new version of the app are
// photographed, and a new version that does not start goes to the fixer, up to 2 rounds, as a failed gate does. After
// a review's rework the step runs again, with the same rounds; its newest result is what the delivery shows.
import { agent, deliver, withBrowser, workflow, type Json, type Schema } from "@conveyor/kernel";
import { checker, fixer, judge } from "../agents/agents.ts";
import base, { Change } from "./careful-development.ts";

const texts = { type: "array", items: { type: "string" } };
// What the checker hands on: the checks (files of Playwright tests, each with the number of the point it tests), visual faults it names, and notes.
export const Checks: Schema = {
  type: "object", required: ["checks", "faults", "notes"], additionalProperties: false,
  properties: { checks: { type: "array", items: { type: "object", required: ["name", "source", "point", "already"], additionalProperties: false, properties: { name: { type: "string" }, source: { type: "string" }, point: { type: "integer" }, already: { type: "boolean" } } } as Json }, faults: texts, notes: texts },
};

const browsing = withBrowser(base, "ticket-to-merge-request-browser", {
  title: "Ticket to merge request, with browser",
  reads: ["plan", "implement"],
  fix: agent(fixer, { in: ["plan", "browse"], out: Change, retries: 2, backoff: "30s" }),
  // A fresh session that reads the ticket, the approved points, the diff and the browser step's findings, never `implement`.
  // A checker that fails loses its evidence, never the run.
  checker: agent(checker, { in: ["plan", "diff", "browse"], pictures: "browse", out: Checks, retries: 1, backoff: "30s", optional: true }),
  // Only the confirmed failures and the visual faults, never the checks that could not be judged.
  fixChecks: agent(fixer, { in: ["plan", "checks.reason?"], out: Change, retries: 2, backoff: "30s" }),
  judge,
});

export default workflow("ticket-to-merge-request-browser", {
  title: "Ticket to merge request, with browser",
  steps: { ...browsing.steps, deliver: deliver({ in: [...(base.steps.deliver as { in: string[] }).in, "browse", "checks?", "fixBrowse?", "fixChecks?", "fixRebrowse?", "fixRechecks?"], timeout: "5m", retries: 2, backoff: "30s" }) },
  flow: browsing.flow,
});
