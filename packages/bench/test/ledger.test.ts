// Intent: CNV-31. One ledger keeps the rules for every kind of bench trial: numbering, matching hashes, order, spend stops and
// void trials. A stub trial and a temporary folder stand in for the engine and the model; nothing here calls either.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pending, readTrials, runLedger, type LedgerOptions, type Slot, type VoidOutcome } from "@conveyor/bench";
import { scratch } from "../../kernel/test/scratch.ts";

interface T { id: string; hash: string; trial: number; costUsd: number; parked?: boolean }

/** A ledger over a folder: each trial is saved as `<id>-<hash>-NNN.json`, as the role path names its files. */
function ledger(dir: string, slots: Slot[], extra: Partial<LedgerOptions<Slot, T>> & { saved?: T[]; outcomes?: ((s: Slot, n: number) => T | VoidOutcome)[] } = {}) {
  const ran: string[] = [];
  const outcomes = [...(extra.outcomes ?? [])];
  const options: LedgerOptions<Slot, T> = {
    slots, saved: extra.saved ?? [], keyOf: (t) => t, trials: 2, fill: true, costOf: (t) => t.costUsd,
    run: async (s, n) => { ran.push(`${s.id}#${n}`); return outcomes.shift()?.(s, n) ?? { id: s.id, hash: s.hash, trial: n, costUsd: 1 }; },
    save: async (s, t) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${s.id}-${s.hash}-${String(t.trial).padStart(3, "0")}.json`), JSON.stringify(t)); },
    ...extra,
  };
  return { options, ran };
}

const a = { id: "a", hash: "h2" };
const b = { id: "b", hash: "h1" };
const voids = (halt = false) => (): VoidOutcome => ({ void: "outage", costUsd: 0.5, halt });

test("numbers continue from the highest saved trial at any hash, and no file is written twice", async () => {
  const dir = scratch("ledger");
  const saved = [{ id: "a", hash: "h1", trial: 1, costUsd: 1 }, { id: "a", hash: "h1", trial: 4, costUsd: 1 }];
  const { options, ran } = ledger(dir, [a], { saved });
  await runLedger(options);
  assert.deepEqual(ran, ["a#5", "a#6"]);
  assert.deepEqual(readdirSync(dir), ["a-h2-005.json", "a-h2-006.json"]);
});

test("fill counts only the trials at the current hash that count; without fill, trials more are added", async () => {
  const saved = [{ id: "a", hash: "h2", trial: 1, costUsd: 1 }, { id: "a", hash: "h2", trial: 2, costUsd: 1, parked: true }, { id: "a", hash: "h1", trial: 3, costUsd: 1 }];
  const counts = (t: T) => !t.parked;
  assert.deepEqual(pending({ slots: [a], saved, keyOf: (t) => t, counts, trials: 2, fill: true }).map((p) => p.trial), [4]);
  assert.deepEqual(pending({ slots: [a], saved, keyOf: (t) => t, counts, trials: 2, fill: false }).map((p) => p.trial), [4, 5]);
});

test("trials run one round at a time across the slots", async () => {
  const { options, ran } = ledger(scratch("ledger"), [a, b], { saved: [{ id: "b", hash: "h1", trial: 1, costUsd: 1 }], trials: 3 });
  await runLedger(options);
  assert.deepEqual(ran, ["a#1", "b#2", "a#2", "b#3", "a#3"]);
});

test("a spend stop starts nothing more and lists each trial not started with its number; void spend counts towards it", async () => {
  const { options, ran } = ledger(scratch("ledger"), [a, b], { stopAtUsd: 1.5, outcomes: [voids()] });
  const run = await runLedger(options);
  assert.deepEqual(ran, ["a#1", "b#1"], "$0.50 void and $1 saved reach the $1.50 stop");
  assert.deepEqual(run.stop, { stopAtUsd: 1.5, spentUsd: 1.5, leftOut: [{ id: "a", trial: 1 }, { id: "b", trial: 2 }] });
});

test("a void trial is never saved, and the next trial of its slot takes its number", async () => {
  const dir = scratch("ledger");
  const { options, ran } = ledger(dir, [a], { outcomes: [voids()] });
  const run = await runLedger(options);
  assert.deepEqual(ran, ["a#1", "a#1"]);
  assert.deepEqual(run.voided, [{ id: "a", trial: 1, void: "outage", costUsd: 0.5, halt: false }]);
  assert.deepEqual(readdirSync(dir), ["a-h2-001.json"]);
  assert.equal(run.halted, null);
});

test("a void that halts stops at once, and three voids in a row halt with the last reason", async () => {
  const halting = ledger(scratch("ledger"), [a, b], { outcomes: [voids(true)] });
  const once = await runLedger(halting.options);
  assert.deepEqual([halting.ran, once.halted], [["a#1"], "a #1: outage"]);
  const three = ledger(scratch("ledger"), [a, b], { trials: 3, outcomes: [voids(), voids(), voids()] });
  const run = await runLedger(three.options);
  assert.deepEqual(three.ran, ["a#1", "b#1", "a#1"]);
  assert.equal(run.halted, "three trials in a row were void; the last: outage");
  assert.equal(run.trials.length, 0);
});

test("a file saved by an older bench is still read, in file order, and a missing folder reads as none", async () => {
  const dir = scratch("ledger");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "small-fix-002.json"), JSON.stringify({ case: "small-fix", trial: 2, state: "parked" }));
  writeFileSync(join(dir, "small-fix-001.json"), JSON.stringify({ case: "small-fix", trial: 1, state: "delivered" }));
  writeFileSync(join(dir, "notes.txt"), "not a trial");
  assert.deepEqual((await readTrials<{ trial: number }>(dir)).map((t) => t.trial), [1, 2]);
  assert.deepEqual(await readTrials(join(dir, "none")), []);
});
