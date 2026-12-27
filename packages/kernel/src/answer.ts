// The one place that decides what answering a waiting gate does, whichever route the answer came by: the page, a
// label, a ticket comment, a thumbs-up, the command line or MCP. Each route proves only who asked, and replies.
import type { Engine } from "./engine.ts";
import type { Event } from "./journal.ts";
import { protectedFiles } from "./rules.ts";
import { standing } from "./standing.ts";
import type { Project, RuleSettings } from "./types.ts";

/** The plan's gate. */
export const PLAN_STEP = "approve";

/** The line that allows exactly these files, in the form an approval's comment carries it. */
export const allowLine = (files: readonly string[]): string => `allow: ${files.join(", ")}`;

/** The files the newest plan lists. */
export function plannedFiles(events: Event[]): string[] {
  const plan = standing(events).plan?.output as { files?: unknown } | null | undefined;
  return Array.isArray(plan?.files) ? plan.files.filter((f): f is string => typeof f === "string") : [];
}

/** The protected files the newest plan lists, found by code with the rules' own matcher: never a model. */
export const listedProtected = (rules: RuleSettings | undefined, events: Event[]): string[] => protectedFiles(rules ?? {}, plannedFiles(events));

/**
 * The protected files an answer allows without a typed `allow:` line: approving a plan allows exactly the protected
 * files it lists, unless its project asks for them to be typed. Any other answer, or no project, allows none.
 */
export function approvalAllows(project: Project | undefined, step: string, choice: string, events: Event[]): string[] {
  if (step !== PLAN_STEP || choice !== "approve" || !project || project.protectedOk === "typed") return [];
  return listedProtected(project.rules, events);
}

export interface Answer {
  runId: string;
  step: string;
  /** The gate's visit the answer was meant for; unset: whichever visit is open. */
  visit?: number;
  choice: string;
  /** What the person wrote with the answer. */
  words: string;
  /** The run's project as the definitions hold it now, or undefined when it is no longer defined. */
  project: Project | undefined;
  traceparent?: string;
}

export type Answered = { outcome: "applied"; allowed: string[] } | { outcome: "taken"; error: Error };

/**
 * Answers a waiting gate, adding the allow line an approval stands for. When two answers arrive together, the one
 * that finds the gate no longer open is `taken`, with the engine's error; an error while the gate is still open, such
 * as a busy run or a choice the gate does not take, is thrown.
 */
export async function answerWaiting(engine: Engine, answer: Answer): Promise<Answered> {
  const { runId, step, visit, choice, words, project, traceparent } = answer;
  const allowed = approvalAllows(project, step, choice, await engine.store.events(runId));
  const comment = allowed.length ? [words, allowLine(allowed)].filter(Boolean).join("\n") : words;
  try {
    await engine.answerGate(runId, step, choice, comment, traceparent);
  } catch (error) {
    const open = standing(await engine.store.events(runId)).gate;
    if (open?.step === step && (visit === undefined || open.visit === visit)) throw error;
    return { outcome: "taken", error: error as Error };
  }
  return { outcome: "applied", allowed };
}
