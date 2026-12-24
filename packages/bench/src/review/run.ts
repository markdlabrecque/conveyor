// Runs the labelled set through the reviewer prompt, one model at a time, and saves each review where a later run finds it.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Definitions } from "@conveyor/kernel";
import { askReviewer, askReviewerPi, renderReview, reviewStep, type ReviewAnswer } from "./ask.ts";
import type { ReviewTrial } from "./score.ts";
import { itemClass, type LoadedItem } from "./set.ts";

/** Results sit under the definitions commit and the model, so a replay finds exactly what that prompt and model produced. */
export const reviewResultsDir = (data: string, commit: string, model: string) => join(data, "review", commit, model);

export async function savedReviews(data: string, commit: string, model: string): Promise<ReviewTrial[]> {
  const dir = reviewResultsDir(data, commit, model);
  if (!existsSync(dir)) return [];
  const out: ReviewTrial[] = [];
  for (const name of (await readdir(dir)).filter((n) => n.endsWith(".json")).sort()) out.push(JSON.parse(await readFile(join(dir, name), "utf8")));
  return out;
}

export interface ReviewBenchOptions {
  data: string;
  definitions: Definitions;
  commit: string;
  items: LoadedItem[];
  models: string[];
  trials: number;
  /** Starts no further review once the reviews so far, all models together, have cost this much at list price. */
  stopAtUsd?: number;
  ask?: (input: { model: string; prompt: string; system: string; schema: unknown }) => Promise<ReviewAnswer>;
  onReview?: (trial: ReviewTrial) => void;
  onFailure?: (item: string, model: string, error: Error) => void;
}

export interface ReviewBenchRun {
  /** Reviews that ran now. */
  ran: ReviewTrial[];
  /** The reviews the options asked for that were already saved and so not run again. */
  reused: number;
  stopped: { spentUsd: number; leftOut: number } | null;
  failed: number;
}

/** The reviews still to run: those the models have not yet saved for the item as it is now, up to `trials` each. */
export async function pendingReviews(o: Pick<ReviewBenchOptions, "data" | "commit" | "items" | "models" | "trials">): Promise<{ item: LoadedItem; model: string; trial: number }[]> {
  const pending: { item: LoadedItem; model: string; trial: number }[] = [];
  for (const model of o.models) {
    const saved = await savedReviews(o.data, o.commit, model);
    for (const item of o.items) {
      const have = saved.filter((t) => t.item === item.id && t.itemHash === item.hash);
      // A saved review of an item since edited stays on disk, unused; the next trial number never reuses its file name.
      const used = Math.max(0, ...saved.filter((t) => t.item === item.id).map((t) => t.trial));
      for (let n = 0; n < o.trials - have.length; n++) pending.push({ item, model, trial: used + 1 + n });
    }
  }
  // One round at a time, so a spend stop leaves out the last rounds of every item, not all of the last items.
  return pending.sort((a, b) => a.trial - b.trial || a.model.localeCompare(b.model) || a.item.id.localeCompare(b.item.id));
}

export async function runReviewBench(o: ReviewBenchOptions): Promise<ReviewBenchRun> {
  const step = reviewStep(o.definitions);
  const pending = await pendingReviews(o);
  const wanted = o.items.length * o.models.length * o.trials;
  const run: ReviewBenchRun = { ran: [], reused: wanted - pending.length, stopped: null, failed: 0 };
  const ask = o.ask ?? ((i) => (step.backend === "pi" ? askReviewerPi : askReviewer)({ ...i, schema: i.schema as never }));
  let spent = 0;
  let inARow = 0;
  for (const [index, { item, model, trial }] of pending.entries()) {
    if (o.stopAtUsd !== undefined && spent >= o.stopAtUsd) {
      run.stopped = { spentUsd: spent, leftOut: pending.length - index };
      break;
    }
    let answer: ReviewAnswer;
    try {
      answer = await ask({ model, prompt: renderReview(step.prompt, item), system: item.system, schema: step.out });
    } catch (error) {
      run.failed++;
      o.onFailure?.(item.id, model, error as Error);
      // A sign-in or network fault fails every call: stop instead of trying the rest.
      if (++inARow >= 3) throw new Error(`three reviews in a row failed; the last: ${(error as Error).message}`);
      continue;
    }
    inARow = 0;
    spent += answer.costUsd;
    const saved: ReviewTrial = {
      item: item.id, itemHash: item.hash, model, definitions: o.commit, trial, blocking: answer.blocking, notes: answer.notes,
      costUsd: answer.costUsd, durationMs: answer.durationMs, at: new Date().toISOString(),
    };
    const dir = reviewResultsDir(o.data, o.commit, model);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${item.id}-${String(trial).padStart(3, "0")}.json`), `${JSON.stringify(saved, null, 2)}\n`);
    run.ran.push(saved);
    o.onReview?.(saved);
  }
  return run;
}

/** What a run of the given size would send: the reviews to run now, and the models' mix of faulty and clean items. */
export function describePlan(items: LoadedItem[], pending: number): string {
  const count = (c: ReturnType<typeof itemClass>) => items.filter((i) => itemClass(i) === c).length;
  return `${items.length} diffs (${count("faulty")} with a blocking fault, ${count("clean")} clean, ${count("minor")} with minor faults only); ${pending} reviews to run`;
}
