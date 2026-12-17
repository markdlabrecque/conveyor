import type { CaseComparison, Comparison, Side } from "./compare.ts";
import type { Ceiling } from "./cost.ts";
import type { TrialResult } from "./run.ts";

const usd = (v: number | null) => (v === null ? "-" : `$${v.toFixed(4)}`);
const secs = (v: number | null) => (v === null ? "-" : v < 1000 ? `${v.toFixed(0)}ms` : `${(v / 1000).toFixed(1)}s`);
const num = (v: number | null) => (v === null ? "-" : v.toFixed(v >= 100 ? 0 : 2));

export function formatCeiling(c: Ceiling, trials: number, cases: number): string {
  return [
    `${cases} cases x ${trials} trials = ${c.tickets} tickets.`,
    `Up to ${c.minutes} agent minutes, from the agents' limits. Nothing limits the cost unless --stop-at-usd is given.`,
    ...c.perCase.map((p) => `  ${p.id.padEnd(22)} ${p.minutes} minutes per trial`),
    "Nothing ran. Run again with --yes to start.",
  ].join("\n");
}

export function formatTrials(results: TrialResult[]): string {
  const lines: string[] = [];
  for (const id of [...new Set(results.map((r) => r.case))]) {
    const rs = results.filter((r) => r.case === id);
    lines.push(`${id.padEnd(22)} ${rs.filter((r) => r.passed).length}/${rs.length} passed`);
    for (const r of rs.filter((x) => !x.passed)) lines.push(`    trial ${r.trial}: ${r.why}`);
  }
  const total = results.reduce((s, r) => s + r.costUsd, 0);
  lines.push(`${results.length} trials, ${results.filter((r) => r.passed).length} passed, cost ${usd(total)}`);
  return lines.join("\n");
}

const cell = (s: Side) => `${s.passes}/${s.trials}${s.allPassed ? " all" : ""}`;

export function formatComparison(c: Comparison): string {
  const lines = [`A = ${c.a.slice(0, 12)}  B = ${c.b.slice(0, 12)}`, "", c.summary, ""];
  const head = (name: string) => name.padEnd(22);
  lines.push(`${head("case")} ${"passes A".padEnd(10)} ${"passes B".padEnd(10)} changed`);
  for (const k of c.cases) lines.push(`${head(k.case)} ${cell(k.a).padEnd(10)} ${cell(k.b).padEnd(10)} ${k.changed ? "yes" : "no"}`);
  const rows: [string, (s: Side) => string][] = [
    ["cost", (s) => usd(s.costUsd)], ["tokens in/out", (s) => `${num(s.inputTokens)}/${num(s.outputTokens)}`],
    ["time", (s) => secs(s.durationMs)], ["fix rounds", (s) => num(s.fixRounds)],
  ];
  lines.push("", "Per trial, the mean:");
  for (const k of c.cases) {
    lines.push(`  ${k.case}`);
    for (const [name, show] of rows) lines.push(`    ${name.padEnd(14)} A ${show(k.a).padStart(14)}   B ${show(k.b).padStart(14)}`);
    for (const note of k.notes) lines.push(`    note: ${note}`);
  }
  return lines.join("\n");
}

export type { CaseComparison };
