// The one ledger every kind of bench trial keeps: whole runs, one-role trials and labelled reviews. It owns the rules for
// saved results; each path only runs one trial and says where its file goes.
// - Numbering: a slot's next trial is the highest number any saved file of the slot has used, at any hash, plus one, so a
//   file name is never reused. A void trial uses no number.
// - Matching hashes: under fill a slot is missing `trials` less its saved trials at its current hash that count; without
//   fill, `trials` more are added.
// - Order: one round at a time, every slot in the order given, then every slot again, so a stop leaves out the last rounds.
// - Spend stop: once the trials so far, void ones too, have cost `stopAtUsd`, no further trial starts; each one not started is listed.
// - Void: a trial that says nothing of the model (an outage, a usage limit, a drifted input) is never saved or scored. It
//   halts the run when it says so, or when it is the third void in a row; nothing starts after a halt.
import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface Slot { id: string; hash: string }
/** What the ledger reads of a saved trial, whatever its path's layout. */
export interface Kept { id: string; hash: string; trial: number }
/** A trial that could not be scored. `costUsd` still counts towards the spend stop; `halt` says another trial would meet the fault too. */
export interface VoidOutcome { void: string; costUsd: number; halt: boolean }
export type Voided = VoidOutcome & { id: string; trial: number };
export interface LedgerStop { stopAtUsd: number; spentUsd: number; leftOut: { id: string; trial: number }[] }

export interface LedgerPlan<S extends Slot, T> {
  slots: S[];
  /** The trials already saved, of these slots and any other. */
  saved: T[];
  keyOf: (t: T) => Kept;
  /** False for a saved trial that is read but never scored, such as an old file of a run a usage limit parked. */
  counts?: (t: T) => boolean;
  trials: number;
  fill: boolean;
}

export interface LedgerOptions<S extends Slot, T> extends LedgerPlan<S, T> {
  stopAtUsd?: number;
  run: (slot: S, trial: number) => Promise<T | VoidOutcome>;
  costOf: (t: T) => number;
  save: (slot: S, result: T) => Promise<void>;
  onTrial?: (t: T) => void;
  onVoid?: (v: Voided) => void;
}

export interface LedgerRun<T> { trials: T[]; voided: Voided[]; stop: LedgerStop | null; halted: string | null }

/** Every saved trial in a results folder, in file order; none when the folder is missing. */
export async function readTrials<T>(dir: string): Promise<T[]> {
  if (!existsSync(dir)) return [];
  const names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(join(dir, n), "utf8")) as T));
}

const isVoid = <T>(r: T | VoidOutcome): r is VoidOutcome => typeof r === "object" && r !== null && "void" in r;

/** The saved trials of a slot that count, at its current hash. */
export const current = <S extends Slot, T>(o: Pick<LedgerPlan<S, T>, "saved" | "keyOf" | "counts">, slot: Slot): T[] =>
  o.saved.filter((t) => { const k = o.keyOf(t); return k.id === slot.id && k.hash === slot.hash && (o.counts?.(t) ?? true); });

const lastUsed = <S extends Slot, T>(o: LedgerPlan<S, T>, slot: Slot) =>
  Math.max(0, ...o.saved.map(o.keyOf).filter((k) => k.id === slot.id).map((k) => k.trial));

/** How many trials of the slot are still to run. */
export const missing = <S extends Slot, T>(o: LedgerPlan<S, T>, slot: Slot): number =>
  o.fill ? Math.max(0, o.trials - current(o, slot).length) : o.trials;

/** The trials a run would start, in the order it starts them, each with its number. */
export function pending<S extends Slot, T>(o: LedgerPlan<S, T>): { slot: S; trial: number }[] {
  const left = o.slots.map((s) => ({ slot: s, missing: missing(o, s), next: lastUsed(o, s) + 1 }));
  const out: { slot: S; trial: number }[] = [];
  for (let round = 0; round < Math.max(0, ...left.map((l) => l.missing)); round++) {
    for (const l of left) if (round < l.missing) out.push({ slot: l.slot, trial: l.next++ });
  }
  return out;
}

export async function runLedger<S extends Slot, T>(o: LedgerOptions<S, T>): Promise<LedgerRun<T>> {
  const out: LedgerRun<T> = { trials: [], voided: [], stop: null, halted: null };
  const left = o.slots.map((s) => ({ slot: s, missing: missing(o, s), next: lastUsed(o, s) + 1 }));
  let spent = 0;
  let inARow = 0;
  for (let round = 0; round < Math.max(0, ...left.map((l) => l.missing)) && !out.halted; round++) {
    for (const l of left) {
      if (round >= l.missing) continue;
      if (o.stopAtUsd !== undefined && spent >= o.stopAtUsd) {
        out.stop ??= { stopAtUsd: o.stopAtUsd, spentUsd: 0, leftOut: [] };
        out.stop.leftOut.push({ id: l.slot.id, trial: l.next++ });
        continue;
      }
      const trial = l.next;
      const result = await o.run(l.slot, trial);
      if (isVoid(result)) {
        // A void trial is never saved, and the next trial of the slot takes its number.
        const voided: Voided = { id: l.slot.id, trial, void: result.void, costUsd: result.costUsd, halt: result.halt };
        spent += result.costUsd;
        out.voided.push(voided);
        o.onVoid?.(voided);
        if (result.halt) out.halted = `${l.slot.id} #${trial}: ${result.void}`;
        else if (++inARow >= 3) out.halted = `three trials in a row were void; the last: ${result.void}`;
        if (out.halted) break;
        continue;
      }
      inARow = 0;
      l.next++;
      spent += o.costOf(result);
      await o.save(l.slot, result);
      out.trials.push(result);
      o.onTrial?.(result);
    }
  }
  if (out.stop) out.stop.spentUsd = spent;
  return out;
}
