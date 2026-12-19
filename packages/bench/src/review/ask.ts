// The one place the reviewer's prompt is rendered and sent to a model for a recorded change. review.journey.ts and
// `foundry bench review` both go through it, so a score is for the prompt that journey checks.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { FIXED_ENV } from "../../../agent/src/claude.ts";
import { renderPrompt } from "../../../agent/src/prompt.ts";
import { tempFolder, type Definitions, type Json } from "@foundry/kernel";

export interface ReviewInput {
  ticket: { id: string; title: string; body: string; comments?: Json };
  diff: string;
  /** The target repository's instructions as the agent step appends them. */
  system: string;
  /** What the fix round listed as made-up data; null on the first look, as the journey has always passed it. */
  reworkMadeUp?: Json;
}

export interface ReviewAnswer {
  blocking: string[];
  notes: string[];
  /** Claude Code's own figure at list price; a subscription is not billed by it. */
  costUsd: number;
  durationMs: number;
}

/** The workflow's review step, from the definitions the run loaded. */
export function reviewStep(definitions: Definitions) {
  const step = definitions.workflows["ticket-to-merge-request"]?.steps.review;
  if (!step || step.kind !== "agent" || !step.agent?.prompt?.text || !step.out) throw new Error("ticket-to-merge-request has no agent review step with a prompt");
  return { model: step.agent.model, prompt: step.agent.prompt.text, out: step.out };
}

export function renderReview(promptText: string, input: Omit<ReviewInput, "system">): string {
  return renderPrompt(promptText, { ticket: input.ticket, inputs: { diff: input.diff, "rework.made_up": input.reworkMadeUp ?? null } });
}

/** As the agent step runs it: nothing of the caller's Claude Code settings, only where it signs in. */
export function reviewerEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(from).filter(([k]) => !k.startsWith("CLAUDE") || k === "CLAUDE_CONFIG_DIR" || k === "CLAUDE_CODE_OAUTH_TOKEN")),
    ...FIXED_ENV,
  };
}

/** The agent step's own limit for a review: its 10 minutes and a minute's grace. */
export const REVIEW_TIMEOUT_MS = 11 * 60_000;

/** Sends one rendered review to a model through the `claude` command, with no tools and no repository. */
export async function askReviewer(input: { command?: string; model: string; prompt: string; system: string; schema: Json; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<ReviewAnswer> {
  const empty = tempFolder("review");
  const started = Date.now();
  try {
    const args = ["--print", "--model", input.model, "--tools", "", "--output-format", "json", "--json-schema", JSON.stringify(input.schema),
      "--append-system-prompt", input.system, "--setting-sources=", "--strict-mcp-config", "--no-session-persistence"];
    const child = spawn(input.command ?? "claude", args, { cwd: empty, env: input.env ?? reviewerEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    // A hung call must end as a failure, so that a run's three-failures stop counts it.
    const limit = input.timeoutMs ?? REVIEW_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, limit);
    const status = await new Promise<number | null>((done, fail) => {
      child.on("error", fail);
      child.on("close", done);
      child.stdin.on("error", () => {});
      child.stdin.end(input.prompt);
    }).finally(() => clearTimeout(timer));
    if (timedOut) throw new Error(`claude gave no answer in ${Math.round(limit / 1000)} seconds and was stopped`);
    if (status !== 0) throw new Error(`claude exited ${status}: ${(stderr || stdout).slice(-2000)}`);
    const result = JSON.parse(stdout);
    const out = result.structured_output;
    if (!out || !Array.isArray(out.blocking)) throw new Error(`claude gave no review: ${stdout.slice(-500)}`);
    return { blocking: out.blocking, notes: Array.isArray(out.notes) ? out.notes : [], costUsd: result.total_cost_usd ?? 0, durationMs: Date.now() - started };
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}
