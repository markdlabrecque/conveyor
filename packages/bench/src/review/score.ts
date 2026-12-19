import { KINDS, ORIGINS, itemClass, type Kind, type LoadedItem, type Origin } from "./set.ts";

/** One review of one item by one model, as saved. */
export interface ReviewTrial {
  item: string;
  /** The item's hash when the trial ran; a result for an edited item is not scored. */
  itemHash: string;
  model: string;
  /** The definitions commit whose reviewer prompt was sent, in full. */
  definitions: string;
  trial: number;
  blocking: string[];
  notes: string[];
  costUsd: number;
  durationMs: number;
  at: string;
}

const pathOf = (file: string) => file.replace(/^\.\//, "").trim().toLowerCase();

/** A finding catches a labelled fault when it names the fault's file and, if the label gives words, holds all of them. */
export function catches(finding: string, label: { file: string; match?: string[] }): boolean {
  const text = finding.toLowerCase();
  const path = pathOf(label.file);
  if (!text.includes(path) && !text.includes(path.split("/").at(-1)!)) return false;
  return (label.match ?? []).every((m) => new RegExp(m, "i").test(finding));
}

/** The paths a diff changes, from its `diff --git` lines. */
export function diffFiles(diff: string): string[] {
  return [...new Set([...diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((m) => m[2]!))];
}

/** Whether a finding names a file of the change, by its path or its file name. */
export function namesFile(finding: string, files: string[]): boolean {
  return files.some((f) => finding.includes(f) || finding.includes(f.split("/").at(-1)!));
}

// A heuristic for "says how to fix it": the prompt asks every finding to name the fix, and findings say it with these words.
const FIX = /\b(fix(es|ed)?\b|should|must|needs? to|instead|replace|restore|revert|remove|rename|add|use|label|guard|change [^.]* to)\b/i;
export const namesFix = (finding: string): boolean => FIX.test(finding);

interface Tally { caught: number; total: number }
const rate = (t: Tally) => (t.total ? t.caught / t.total : null);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

export interface Score {
  model: string;
  /** Reviews scored; results for items no longer in the set, or edited since, are left out. */
  reviews: number;
  recall: { overall: Tally; byKind: Record<Kind, Tally>; byOrigin: Record<Origin, Tally> };
  /** Reviews of clean items that blocked, out of all reviews of clean items. */
  falseAlarms: Tally;
  costUsdPerReview: number | null;
  secondsPerReview: number | null;
  findings: { blocking: number; namingFile: number; namingFix: number };
  /** For each labelled blocking fault, in how many of its reviews it was caught: replays compare faults one by one. */
  faults: { fault: string; kind: Kind; caught: number; reviews: number }[];
}

const empty = (): Tally => ({ caught: 0, total: 0 });

export function scoreModel(model: string, items: LoadedItem[], trials: ReviewTrial[]): Score {
  const byItem = new Map(items.map((i) => [i.id, i]));
  const own = trials.filter((t) => t.model === model && byItem.get(t.item)?.hash === t.itemHash);
  const recall = { overall: empty(), byKind: Object.fromEntries(KINDS.map((k) => [k, empty()])) as Record<Kind, Tally>, byOrigin: Object.fromEntries(ORIGINS.map((o) => [o, empty()])) as Record<Origin, Tally> };
  const falseAlarms = empty();
  const findings = { blocking: 0, namingFile: 0, namingFix: 0 };
  const faults = new Map<string, Score["faults"][number]>();
  for (const t of own) {
    const item = byItem.get(t.item)!;
    const files = diffFiles(item.diff);
    findings.blocking += t.blocking.length;
    findings.namingFile += t.blocking.filter((b) => namesFile(b, files)).length;
    findings.namingFix += t.blocking.filter(namesFix).length;
    const kind = itemClass(item);
    if (kind === "clean") {
      falseAlarms.total++;
      if (t.blocking.length) falseAlarms.caught++;
      continue;
    }
    item.labels.forEach((label, index) => {
      if (label.severity !== "blocking") return;
      const hit = t.blocking.some((b) => catches(b, label));
      for (const tally of [recall.overall, recall.byKind[label.kind], recall.byOrigin[item.origin]]) {
        tally.total++;
        if (hit) tally.caught++;
      }
      const id = `${item.id}#${index + 1}`;
      const entry = faults.get(id) ?? { fault: id, kind: label.kind, caught: 0, reviews: 0 };
      entry.reviews++;
      if (hit) entry.caught++;
      faults.set(id, entry);
    });
  }
  return {
    model, reviews: own.length, recall, falseAlarms, findings,
    costUsdPerReview: own.length ? sum(own.map((t) => t.costUsd)) / own.length : null,
    secondsPerReview: own.length ? sum(own.map((t) => t.durationMs)) / own.length / 1000 : null,
    faults: [...faults.values()].sort((a, b) => (a.fault < b.fault ? -1 : 1)),
  };
}

/**
 * Faults that every scored model caught in every one of its reviews. A set where most faults land here cannot tell
 * models apart, so the report shows this count beside the recall it qualifies.
 */
export function saturation(scores: Score[]): { faults: number; caughtByAll: string[] } {
  const ids = [...new Set(scores.flatMap((s) => s.faults.map((f) => f.fault)))].sort();
  const caughtByAll = ids.filter((id) =>
    scores.every((s) => {
      const f = s.faults.find((x) => x.fault === id);
      return !!f && f.reviews > 0 && f.caught === f.reviews;
    }),
  );
  return { faults: ids.length, caughtByAll };
}

const pct = (t: Tally) => (t.total ? `${((100 * t.caught) / t.total).toFixed(0)}% (${t.caught}/${t.total})` : "-");
const share = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(0)}% (${n}/${of})` : "-");

export function formatScores(scores: Score[], dropped: { id: string; why: string }[] = []): string {
  const lines: string[] = [];
  const row = (name: string, cells: string[]) => lines.push(`${name.padEnd(30)}${cells.map((c) => c.padEnd(18)).join("")}`);
  row("", scores.map((s) => s.model));
  row("reviews scored", scores.map((s) => String(s.reviews)));
  row("recall, all faults", scores.map((s) => pct(s.recall.overall)));
  for (const kind of KINDS) row(`  ${kind}`, scores.map((s) => pct(s.recall.byKind[kind])));
  for (const origin of ORIGINS.filter((o) => o !== "clean")) row(`  from ${origin} diffs`, scores.map((s) => pct(s.recall.byOrigin[origin])));
  const sat = saturation(scores);
  row("faults caught every time", [share(sat.caughtByAll.length, sat.faults)]);
  row("false alarms on clean diffs", scores.map((s) => pct(s.falseAlarms)));
  row("cost per review, list price", scores.map((s) => (s.costUsdPerReview === null ? "-" : `$${s.costUsdPerReview.toFixed(4)}`)));
  row("time per review", scores.map((s) => (s.secondsPerReview === null ? "-" : `${s.secondsPerReview.toFixed(1)}s`)));
  row("blocking findings", scores.map((s) => String(s.findings.blocking)));
  row("  that name a file", scores.map((s) => share(s.findings.namingFile, s.findings.blocking)));
  row("  that name a fix", scores.map((s) => share(s.findings.namingFix, s.findings.blocking)));
  if (dropped.length) lines.push("", `Left out, because the two labelling passes disagree: ${dropped.map((d) => d.id).join(", ")}`);
  return lines.join("\n");
}
