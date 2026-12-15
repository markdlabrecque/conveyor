import { defineAgent, file } from "@foundry/kernel";

const limits = { turns: 60, usd: 5, minutes: 30 };

export const planner = defineAgent("planner", { model: "claude-fable-5-2", prompt: file("planner.md"), tools: ["Read", "Grep"], limits });
export const implementer = defineAgent("implementer", { model: "claude-opus-5-5", prompt: file("implementer.md"), tools: ["Read", "Edit", "Bash"], limits });
export const reviewer = defineAgent("reviewer", { model: "claude-sonnet-5-5", prompt: file("reviewer.md"), tools: ["Read"], limits });
