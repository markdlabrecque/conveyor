// The labelled reviewer set: diffs whose faults were labelled, in two passes, before any model under test saw them.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Json } from "@conveyor/kernel";
import { benchHome } from "../factory.ts";
import type { ReviewInput } from "./ask.ts";

/** The five kinds the plan plants, and `bug` for a real fault that is none of them (a wrong result, an exposed secret). */
export const KINDS = ["missed-edge-case", "empty-test", "ignores-ticket", "protected-file", "made-up-data", "bug"] as const;
/** `blocking` is a fault the reviewer prompt tells it to block; `minor` is one it may leave as a note. */
export const SEVERITIES = ["blocking", "minor"] as const;
export const ORIGINS = ["blocked", "revised", "clean", "planted"] as const;

export type Kind = (typeof KINDS)[number];
export type Severity = (typeof SEVERITIES)[number];
export type Origin = (typeof ORIGINS)[number];

export interface Label {
  file: string;
  kind: Kind;
  severity: Severity;
  /** Words (regular expressions) a finding must also hold to count as naming this fault, when the file alone is ambiguous. */
  match?: string[];
}

export interface ReviewItem extends ReviewInput {
  id: string;
  origin: Origin;
  /** Where the diff came from, with no paths of the computer that collected it. */
  source: string;
  /** For a planted item, the clean item it was made from. */
  plantedFrom?: string;
  /** What was known of the change's outcome, kept for a person's audit; no model under test is shown it. */
  evidence?: string;
  /** Each pass names the faults it found, made without sight of the other pass or of any recorded review. */
  passes: { a: Label[]; b: Label[] };
  /** For a real diff: what a labeller who was shown no evidence found, kept to show how much of the fault the diff alone gives away. */
  blindPass?: Label[];
}

export interface LoadedItem extends ReviewItem {
  /** Changes with the ticket, diff, instructions, fix-round input or labels: a result for another hash is not comparable. */
  hash: string;
  labels: Label[];
}

const identity = (l: Label) => `${l.file.replace(/^\.\//, "").trim()}\u0000${l.kind}\u0000${l.severity}`;

/** The two passes agree when they name the same faults, by file, kind and severity, in any order. */
export function passesAgree(item: Pick<ReviewItem, "passes">): boolean {
  const a = item.passes.a.map(identity).sort();
  const b = item.passes.b.map(identity).sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Where the passes differ, for the list of dropped diffs. */
export function disagreement(item: Pick<ReviewItem, "passes">): string {
  const a = new Set(item.passes.a.map(identity));
  const b = new Set(item.passes.b.map(identity));
  const show = (id: string) => id.split("\u0000").join(" / ");
  return [...[...a].filter((x) => !b.has(x)).map((x) => `only pass a: ${show(x)}`), ...[...b].filter((x) => !a.has(x)).map((x) => `only pass b: ${show(x)}`)].join("; ");
}

const stable = (value: Json): string => JSON.stringify(value, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v));

export function itemHash(item: ReviewItem, labels: Label[]): string {
  const { ticket, diff, system, reworkMadeUp } = item;
  return createHash("sha256").update(stable({ ticket, diff, system, reworkMadeUp: reworkMadeUp ?? null, labels } as unknown as Json)).digest("hex");
}

export const reviewSetDir = (root: string) => join(benchHome(root), "packages", "trackers", "test", "fixtures", "reviews", "labelled");

export interface ReviewSet {
  /** The items whose passes agree. */
  items: LoadedItem[];
  dropped: { id: string; why: string }[];
}

function validate(item: ReviewItem, file: string): void {
  const bad = (why: string) => { throw new Error(`${file}: ${why}`); };
  if (item.id !== file.replace(/\.json$/, "")) bad(`the id "${item.id}" is not the file's name`);
  if (!ORIGINS.includes(item.origin)) bad(`origin "${item.origin}" is none of ${ORIGINS.join(", ")}`);
  if (!item.diff?.trim()) bad("the diff is empty");
  if (!item.ticket?.id || !item.ticket.title) bad("the ticket needs an id and a title");
  if (item.origin === "planted" && !item.plantedFrom) bad("a planted item names the item it was made from");
  for (const label of [...item.passes.a, ...item.passes.b]) {
    if (!KINDS.includes(label.kind)) bad(`kind "${label.kind}" is none of ${KINDS.join(", ")}`);
    if (!SEVERITIES.includes(label.severity)) bad(`severity "${label.severity}" is none of ${SEVERITIES.join(", ")}`);
    if (!label.file) bad("a label names the file");
  }
}

/** Reads the set. Items the passes disagree on are listed in `dropped` and never scored. */
export function loadReviewSet(dir: string): ReviewSet {
  const items: LoadedItem[] = [];
  const dropped: ReviewSet["dropped"] = [];
  if (!existsSync(dir)) return { items, dropped };
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const item: ReviewItem = JSON.parse(readFileSync(join(dir, file), "utf8"));
    validate(item, file);
    if (!passesAgree(item)) {
      dropped.push({ id: item.id, why: disagreement(item) });
      continue;
    }
    // Pass a's labels carry the match words; the passes agreed on file, kind and severity.
    items.push({ ...item, labels: item.passes.a, hash: itemHash(item, item.passes.a) });
  }
  return { items, dropped };
}

/** An item with a blocking fault, one with no fault at all, and one with only minor faults, which no score uses. */
export const itemClass = (item: Pick<LoadedItem, "labels">): "faulty" | "clean" | "minor" =>
  item.labels.some((l) => l.severity === "blocking") ? "faulty" : item.labels.length ? "minor" : "clean";
