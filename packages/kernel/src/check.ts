// `foundry project check`: is this project ready for runs? No model is called.
// It builds the image, runs setup, then runs every gate on the base commit
// several times and says what it saw.
import { join } from "node:path";
import { durationMs } from "./canonical.ts";
import { workflowOf, workflowsOf } from "./engine.ts";
import type { Executor } from "./executor.ts";
import { git, revParse } from "./git.ts";
import type { Definitions, Environment, Project } from "./types.ts";

export interface GateReport {
  name: string;
  /** One entry per round: how long, the exit code, the peak memory when known. */
  rounds: { seconds: number; exitCode: number; peakMb: number | null }[];
  failing: boolean;
  /** Passed in some rounds and failed in others, or took clearly different exit codes. */
  varying: boolean;
  /** The hosts it asked the proxy for, which are all refused. */
  network: string[];
  output: string;
}

export interface CheckReport {
  project: string;
  baseCommit: string;
  image: string | null;
  buildSeconds: number;
  setupSeconds: number;
  /** How the package cache served setup. */
  cache: string;
  /** Registry requests setup made through the proxy. */
  setupRequests: number | null;
  gates: GateReport[];
  setupError?: string;
  /** Things worth a look that do not make the project unready, such as a base branch the repository's own work does not use. */
  warnings: string[];
  ready: boolean;
}

export const ROUNDS = 3;
/** How many merged change requests are looked at. */
export const MERGED_LOOKED_AT = 14;

/**
 * A warning when most of the repository's recently merged change requests went into another branch than `used`, which
 * is then likely the wrong base. `merged` is the branch each went into.
 */
export function baseWarning(used: string, merged: string[]): string | null {
  const others = merged.filter((b) => b !== used);
  if (!merged.length || others.length * 2 <= merged.length) return null;
  const counts = new Map<string, number>();
  for (const b of others) counts.set(b, (counts.get(b) ?? 0) + 1);
  const [top, n] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
  return `the last ${merged.length} merged change requests mostly went into ${top} (${n} of ${merged.length}), but this project uses ${used}: ` +
    `if ${top} is where its work lands, set branch: "${top}" in the project file`;
}
/** One gate pass's limit when no workflow the project offers runs its gates. */
const GATE_MS = 10 * 60_000;

/**
 * How long a run gives the project's gates: the shortest time limit of the gate steps that run them, over the workflows
 * the project offers, since a run of any of them has to fit it.
 */
export function gateLimitMs(definitions: Definitions, project: Project): number {
  const limits = workflowsOf(project)
    .flatMap((id) => Object.values(workflowOf(definitions, project.id, id)?.steps ?? {}))
    .flatMap((step) => (step.kind === "gate" && !Array.isArray(step.gates) ? [durationMs(step.timeout) ?? GATE_MS] : []));
  return limits.length ? Math.min(...limits) : GATE_MS;
}

const seconds = (since: number) => Math.round((Date.now() - since) / 100) / 10;

export async function checkProject(options: {
  executor: Executor; project: Project; environment: Environment; dir: string; id: string; rounds?: number; log?: (line: string) => void;
  /** The time limit of one gate pass, from `gateLimitMs`. */
  gateMs?: number;
  /** The branches the repository's newest merged change requests went into; a failure is a warning, never a failed check. */
  mergedBases?: () => Promise<string[]>;
}): Promise<CheckReport> {
  const { executor, project, environment, dir, id } = options;
  const log = options.log ?? (() => {});
  const rounds = options.rounds ?? ROUNDS;
  const baseCommit = await revParse(project.repo, project.branch ?? "HEAD");
  const report: CheckReport = {
    project: project.id, baseCommit, image: null, buildSeconds: 0, setupSeconds: 0, cache: "none", setupRequests: null, gates: [], warnings: [], ready: false,
  };
  if (options.mergedBases) {
    const used = project.branch ?? (await git(project.repo, "symbolic-ref", "--short", "HEAD").then((s) => s.trim(), () => ""));
    try {
      const warning = used ? baseWarning(used, await options.mergedBases()) : null;
      if (warning) report.warnings.push(warning);
    } catch (error) {
      report.warnings.push(`could not read the recently merged change requests: ${(error as Error).message}`);
    }
  }

  let started = Date.now();
  log("building the image");
  const described = await executor.describe?.(environment);
  report.image = described?.image ?? null;
  report.buildSeconds = seconds(started);

  const workspace = await executor.prepare({
    runId: id, project: project.id, dir: join(dir, id), repo: project.repo, baseCommit, environment, image: report.image,
    ...(project.egress && { egress: project.egress }),
  });
  try {
    started = Date.now();
    log("running setup");
    const before = (await workspace.egress?.())?.length ?? 0;
    try {
      await workspace.setup?.();
    } catch (error) {
      report.setupError = (error as Error).message;
      report.setupSeconds = seconds(started);
      return report;
    }
    report.setupSeconds = seconds(started);
    report.cache = workspace.cache ?? "none";
    const decisions = await workspace.egress?.();
    report.setupRequests = decisions ? decisions.slice(before).filter((d) => d.allowed).length : null;

    const reports = project.gates.map((gate): GateReport => ({ name: gate.name, rounds: [], failing: false, varying: false, network: [], output: "" }));
    for (let round = 1; round <= rounds; round++) {
      await workspace.reset(baseCommit);
      for (const [index, gate] of project.gates.entries()) {
        log(`round ${round}: ${gate.name}`);
        const entry = reports[index]!;
        const begun = Date.now();
        const work = async () => workspace.run(gate.run, AbortSignal.timeout(options.gateMs ?? GATE_MS));
        const seen = workspace.observe ? await workspace.observe(work) : { value: await work(), peakMb: null, network: null };
        entry.rounds.push({ seconds: seconds(begun), exitCode: seen.value.exitCode, peakMb: seen.peakMb });
        for (const host of seen.network ?? []) if (!entry.network.includes(host)) entry.network.push(host);
        if (seen.value.exitCode !== 0) entry.output = seen.value.output.trim().slice(-1000);
      }
    }
    for (const entry of reports) {
      const failed = entry.rounds.filter((r) => r.exitCode !== 0).length;
      entry.failing = failed === entry.rounds.length;
      entry.varying = failed > 0 && failed < entry.rounds.length;
    }
    report.gates = reports;
    report.ready = !reports.some((g) => g.failing || g.varying);
    return report;
  } finally {
    await workspace.dispose();
  }
}

export function formatCheck(report: CheckReport): string {
  const out = [
    `project ${report.project} at ${report.baseCommit.slice(0, 12)}`,
    `image build ${report.buildSeconds}s; setup ${report.setupSeconds}s, package cache ${report.cache}` +
      (report.setupRequests === null ? "" : `, ${report.setupRequests} registry requests`),
  ];
  for (const warning of report.warnings) out.push(`warning: ${warning}`);
  if (report.setupError) out.push(`setup failed: ${report.setupError}`);
  for (const gate of report.gates) {
    const times = gate.rounds.map((r) => r.seconds);
    const peaks = gate.rounds.map((r) => r.peakMb).filter((p): p is number => p !== null);
    const state = gate.failing ? "FAILS" : gate.varying ? "VARIES" : "passes";
    out.push(
      `gate ${gate.name}: ${state}; ${times.map((t) => `${t}s`).join(" ")}` +
        (peaks.length ? `; peak ${Math.max(...peaks)} MiB` : "") +
        (gate.network.length ? `; tried the network: ${gate.network.join(", ")}` : ""),
    );
    if (gate.failing || gate.varying) out.push(gate.output.replace(/^/gm, "    "));
  }
  out.push(report.ready ? "ready" : "not ready");
  return out.join("\n");
}
