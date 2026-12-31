// The agents of the standard workflow. The planner and the reviewer can
// only read; each step has its own session and sees only what its prompt names.
import { defineAgent, file } from "@conveyor/kernel";

const read = ["Read", "Grep", "Glob"];
const write = ["Read", "Edit", "Write", "Bash", "Grep", "Glob"];
// What an agent that plans is asked when it runs out of turns: it leaves no files a later session could go on from.
const planNow = "You have reached your turn limit. Do not read or search any more. Return your plan now, by calling StructuredOutput, from what you have read, and list under risks each point you could not check or settle.";

export const planner = defineAgent("planner", {
  model: "claude-opus-5-5", prompt: file("planner.md"), tools: read, limits: { turns: 30, minutes: 10 }, atTurnLimit: planNow,
});
// Plans again from a person's reason for rejecting a plan, or from their answer to its question.
export const replanner = defineAgent("replanner", {
  model: "claude-sonnet-5-5", prompt: file("replanner.md"), tools: read, limits: { turns: 30, minutes: 10 }, atTurnLimit: planNow,
});
export const refiner = defineAgent("refiner", {
  model: "claude-sonnet-5-5", prompt: file("refiner.md"), tools: read, limits: { turns: 30, minutes: 10 }, atTurnLimit: planNow,
});
export const implementer = defineAgent("implementer", {
  model: "claude-opus-5-5", prompt: file("implementer.md"), tools: write, limits: { turns: 60, minutes: 30 },
});
export const fixer = defineAgent("fixer", {
  model: "claude-sonnet-5-5", prompt: file("fixer.md"), tools: write, limits: { turns: 40, minutes: 20 },
});
// Makes the change and the newest target branch work together before the first delivery.
export const mender = defineAgent("mender", {
  model: "claude-sonnet-5-5", prompt: file("mender.md"), tools: write, limits: { turns: 40, minutes: 20 },
});
// Writes the ticket's browser checks in a session of its own, from the ticket, the approved points, the code and the browser
// step's findings; it never sees the implementer's notes and cannot change a file. 10 minutes at most.
export const checker = defineAgent("checker", {
  model: "claude-sonnet-5-5", prompt: file("checker.md"), tools: read, limits: { turns: 30, minutes: 10 },
});
// Takes the second look at a ticket check that failed: whether the page or the check is wrong. A session of its own, which
// sees neither the implementer's notes nor the fixer's and cannot change a file.
export const judge = defineAgent("judge", {
  model: "claude-sonnet-5-5", prompt: file("judge.md"), tools: read, limits: { turns: 20, minutes: 5 },
});
export const reviewer = defineAgent("reviewer", {
  model: "claude-opus-5-5", prompt: file("reviewer.md"), tools: read, limits: { turns: 30, minutes: 10 },
});

// Revises a change request that was delivered, from what people said about it and what its checks said.
export const reviser = defineAgent("reviser", {
  model: "claude-sonnet-5-5", prompt: file("reviser.md"), tools: write, limits: { turns: 60, minutes: 30 },
});

// Explains, once as a run ends, a stop that no written rule knows: two short lines of what happened and two of a fix.
// It reads no files and runs nothing; the engine gives it only redacted facts about the stopping step.
export const diagnoser = defineAgent("diagnoser", {
  model: "claude-sonnet-5-5", prompt: file("diagnoser.md"), tools: [], limits: { turns: 3, minutes: 5 },
});

// Judges each pair of a site's pictures that differ, before and after a security update. It sees only the pairs'
// reasons and the pictures, reads no files and has no network.
export const siteJudge = defineAgent("site-judge", {
  model: "claude-sonnet-5-5", prompt: file("site-judge.md"), tools: [], limits: { turns: 3, minutes: 10 },
});
// Rates the risk of each update of a site's security update from the changed files in the workspace.
export const riskRater = defineAgent("risk-rater", {
  model: "claude-sonnet-5-5", prompt: file("risk-rater.md"), tools: read, limits: { turns: 30, minutes: 10 },
});
// Repairs a site update that failed to apply through Composer (a conflict or a patch), once, on the run's copy of the
// site with the network open. It never removes or downgrades a plugin, edits plugin code or updates a theme.
export const siteRepairer = defineAgent("site-repairer", {
  model: "claude-sonnet-5-5", prompt: file("site-repairer.md"), tools: write, limits: { turns: 60, minutes: 30 },
});
