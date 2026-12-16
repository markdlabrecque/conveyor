// The agents of the standard workflow. The planner and the reviewer can
// only read; each step has its own session and sees only what its prompt names.
import { defineAgent, file } from "@foundry/kernel";

const read = ["Read", "Grep", "Glob"];
const write = ["Read", "Edit", "Write", "Bash", "Grep", "Glob"];

export const planner = defineAgent("planner", {
  model: "claude-opus-5-5", prompt: file("planner.md"), tools: read, limits: { turns: 30, usd: 2, minutes: 10 },
});
// Plans again from a person's reason for rejecting a plan, or from their answer to its question.
export const replanner = defineAgent("replanner", {
  model: "claude-opus-5-5", prompt: file("replanner.md"), tools: read, limits: { turns: 30, usd: 2, minutes: 10 },
});
export const refiner = defineAgent("refiner", {
  model: "claude-opus-5-5", prompt: file("refiner.md"), tools: read, limits: { turns: 30, usd: 2, minutes: 10 },
});
export const implementer = defineAgent("implementer", {
  model: "claude-opus-5-5", prompt: file("implementer.md"), tools: write, limits: { turns: 60, usd: 5, minutes: 30 },
});
export const fixer = defineAgent("fixer", {
  model: "claude-opus-5-5", prompt: file("fixer.md"), tools: write, limits: { turns: 40, usd: 3, minutes: 20 },
});
// Writes the ticket's browser checks in a session of its own, from the ticket, the approved points, the code and the browser
// step's findings; it never sees the implementer's notes and cannot change a file. $2 and 10 minutes at most.
export const checker = defineAgent("checker", {
  model: "claude-opus-5-5", prompt: file("checker.md"), tools: read, limits: { turns: 30, usd: 2, minutes: 10 },
});
// Takes the second look at a ticket check that failed: whether the page or the check is wrong. A session of its own, which
// sees neither the implementer's notes nor the fixer's and cannot change a file.
export const judge = defineAgent("judge", {
  model: "claude-opus-5-5", prompt: file("judge.md"), tools: read, limits: { turns: 20, usd: 1, minutes: 5 },
});
export const reviewer = defineAgent("reviewer", {
  model: "claude-sonnet-5-5", prompt: file("reviewer.md"), tools: read, limits: { turns: 30, usd: 2, minutes: 10 },
});

// Revises a change request that was delivered, from what people said about it and what its checks said.
export const reviser = defineAgent("reviser", {
  model: "claude-opus-5-5", prompt: file("reviser.md"), tools: write, limits: { turns: 60, usd: 5, minutes: 30 },
});
