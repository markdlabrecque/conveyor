// `foundry project check`: is this project ready for runs? No model is called.
// It builds the image, runs setup, then runs every gate on the base commit
// several times and says what it saw.
import { join } from "node:path";
import type { Executor } from "./executor.ts";
import { revParse } from "./git.ts";
import type { Environment, Project } from "./types.ts";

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
  ready: boolean;
}

export const ROUNDS = 3;
const GATE_MS = 10 * 60_000;
const seconds = (since: number) => Math.round((Date.now() - since) / 100) / 10;

export async function checkProject(options: {
  executor: Executor; project: Project; environment: Environment; dir: string; id: string; rounds?: number; log?: (line: string) => void;
}): Promise<CheckReport> {
  const { executor, project, environment, dir, id } = options;
  const log = options.log ?? (() => {});
  const rounds = options.rounds ?? ROUNDS;
  const baseCommit = await revParse(project.repo, project.branch ?? "HEAD");
  const report: CheckReport = {
    project: project.id, baseCommit, image: null, buildSeconds: 0, setupSeconds: 0, cache: "none", setupRequests: null, gates: [], ready: false,
  };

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
        const work = async () => workspace.run(gate.run, AbortSignal.timeout(GATE_MS));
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
