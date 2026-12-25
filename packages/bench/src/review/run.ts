// Runs the labelled set through the reviewer prompt, one model at a time, and saves each review where a later run finds it.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classify, type Definitions } from "@conveyor/kernel";
import { pending, readTrials, runLedger, type LedgerPlan, type Slot } from "../ledger.ts";
import { askReviewer, askReviewerPi, renderReview, reviewStep, type ReviewAnswer } from "./ask.ts";
import type { ReviewTrial } from "./score.ts";
import { itemClass, type LoadedItem } from "./set.ts";

/** Results sit under the definitions commit and the model, so a replay finds exactly what that prompt and model produced. */
export const reviewResultsDir = (data: string, commit: string, model: string) => join(data, "review", commit, model);

export const savedReviews = (data: string, commit: string, model: string): Promise<ReviewTrial[]> => readTrials(reviewResultsDir(data, commit, model));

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
  /** Reviews that failed: void, never saved. */
  failed: number;
  /** Why no further review started after a failure that would meet every later call, or after three in a row. */
  halted: string | null;
}

interface ReviewSlot extends Slot { item: LoadedItem; model: string }

/** The ledger's view of the reviews: one slot for each model and item, its trials numbered on their own. */
async function plan(o: Pick<ReviewBenchOptions, "data" | "commit" | "items" | "models" | "trials">): Promise<LedgerPlan<ReviewSlot, ReviewTrial>> {
  const slots = o.models.flatMap((model) => o.items.map((item) => ({ id: `${model}/${item.id}`, hash: item.hash, item, model })));
  const saved = (await Promise.all(o.models.map((m) => savedReviews(o.data, o.commit, m)))).flat();
  return { slots, saved, keyOf: (t) => ({ id: `${t.model}/${t.item}`, hash: t.itemHash, trial: t.trial }), trials: o.trials, fill: true };
}

/** The reviews still to run: those the models have not yet saved for the item as it is now, up to `trials` each, one round at a time. */
export async function pendingReviews(o: Pick<ReviewBenchOptions, "data" | "commit" | "items" | "models" | "trials">): Promise<{ item: LoadedItem; model: string; trial: number }[]> {
  return pending(await plan(o)).map(({ slot, trial }) => ({ item: slot.item, model: slot.model, trial }));
}

export async function runReviewBench(o: ReviewBenchOptions): Promise<ReviewBenchRun> {
  const step = reviewStep(o.definitions);
  const planned = await plan(o);
  const reused = o.items.length * o.models.length * o.trials - pending(planned).length;
  const ask = o.ask ?? ((i) => (step.backend === "pi" ? askReviewerPi : askReviewer)({ ...i, schema: i.schema as never }));
  const ledger = await runLedger({
    ...planned, ...(o.stopAtUsd !== undefined && { stopAtUsd: o.stopAtUsd }),
    run: async ({ item, model }, trial) => {
      try {
        const answer = await ask({ model, prompt: renderReview(step.prompt, item), system: item.system, schema: step.out });
        return {
          item: item.id, itemHash: item.hash, model, definitions: o.commit, trial, blocking: answer.blocking, notes: answer.notes,
          costUsd: answer.costUsd, durationMs: answer.durationMs, at: new Date().toISOString(),
        };
      } catch (error) {
        o.onFailure?.(item.id, model, error as Error);
        // An outage or a usage limit fails every later call too.
        const c = classify(error);
        return { void: (error as Error).message, costUsd: 0, halt: c.errorClass === "unreachable" || (c.errorClass === "limit" && c.resumeAt !== undefined) };
      }
    },
    costOf: (t) => t.costUsd,
    save: async ({ model }, t) => {
      const dir = reviewResultsDir(o.data, o.commit, model);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${t.item}-${String(t.trial).padStart(3, "0")}.json`), `${JSON.stringify(t, null, 2)}\n`);
    },
    ...(o.onReview && { onTrial: o.onReview }),
  });
  return {
    ran: ledger.trials, reused, failed: ledger.voided.length, halted: ledger.halted,
    stopped: ledger.stop && { spentUsd: ledger.stop.spentUsd, leftOut: ledger.stop.leftOut.length },
  };
}

/** What a run of the given size would send: the reviews to run now, and the models' mix of faulty and clean items. */
export function describePlan(items: LoadedItem[], pending: number): string {
  const count = (c: ReturnType<typeof itemClass>) => items.filter((i) => itemClass(i) === c).length;
  return `${items.length} diffs (${count("faulty")} with a blocking fault, ${count("clean")} clean, ${count("minor")} with minor faults only); ${pending} reviews to run`;
}
