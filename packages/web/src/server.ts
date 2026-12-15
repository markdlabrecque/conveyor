// The web page of runs: GET requests only, answered from the journal and the
// kernel's measures. The journal is opened read-only.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import {
  Artifacts, compare, formatMeasure, healthLine, queue, readHealth, SqliteJournal, stats,
  type Bundle, type Manifest, type RunRow, type StepRow,
} from "@foundry/kernel";
import { layout } from "./layout.ts";

const FILES: { [path: string]: [string, string] } = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

const RUN_MEASURES = [
  "deliveryRate", "mergedRate", "peopleCommitRate", "revisions", "verifyFirstTryRate", "fixRounds", "ruleBlocks", "unstableGates", "reviewBlockRate",
  "costUsd", "inputTokens", "outputTokens", "durationMs", "gateWaitMs",
] as const;
const STEP_MEASURES = ["durationMs", "costUsd", "inputTokens", "outputTokens", "gateWaitMs"] as const;

class NotFound extends Error {}
class BadRequest extends Error {}

type Measures = { [name: string]: number | null };
/** A measure's number, for a bar's length, and its text as `foundry stats` prints it. */
const cells = (names: readonly string[], measures: object | null) =>
  Object.fromEntries(names.map((name) => {
    const value = measures ? (measures as Measures)[name]! : null;
    return [name, { value, text: formatMeasure(name, value) }];
  }));

const inProgress = (step: StepRow) => step.status === "running" || step.status === "waiting";
const currentStep = (run: RunRow, steps: StepRow[]) =>
  run.finishedAt === null ? steps.filter((s) => s.runId === run.runId).findLast(inProgress) : undefined;

async function runList(store: SqliteJournal) {
  const steps = await store.steps();
  return (await store.runs()).reverse().map((run) => ({ ...run, current: currentStep(run, steps)?.step ?? null }));
}

async function runView(store: SqliteJournal, artifacts: Artifacts, runId: string) {
  const run = await store.run(runId);
  if (!run) throw new NotFound(`run "${runId}" does not exist`);
  const manifest: Manifest = (await store.events(runId))[0]!.payload.manifest;
  const bundle: Bundle = JSON.parse(await artifacts.read(runId, manifest.bundle));
  const rows = await store.steps(runId);
  const measured = await stats(store, ["step"], { run: runId });
  const whole = await stats(store, ["workflow"], { run: runId });
  const current = currentStep(run, rows);
  const graph = layout(bundle.workflow);
  const steps = Object.fromEntries(Object.keys(bundle.workflow.steps).map((id) => {
    const visits = rows.filter((r) => r.step === id);
    const last = visits.at(-1);
    const measures = measured.steps.find((r) => r.group.step === id)?.measures;
    return [id, {
      // A run that ended mid-step leaves its step row unfinished.
      status: !last ? "not reached" : run.finishedAt !== null && inProgress(last) ? "stopped" : last.status,
      executions: measures?.executions ?? 0,
      startedAt: current?.step === id ? current.startedAt : null,
      measures: cells(STEP_MEASURES, measures ?? null),
    }];
  }));
  // What each gate said about tests, from its last execution: names only, cut short.
  const gates = Object.fromEntries(Object.entries(bundle.workflow.steps).flatMap(([id, def]) => {
    const output = rows.filter((r) => r.step === id).at(-1)?.output as { [k: string]: unknown[] } | null | undefined;
    if (def.kind !== "gate" || !output) return [];
    const named = (items: unknown) => (Array.isArray(items) ? items.slice(0, 50).map((i) => (typeof i === "string" ? i : JSON.stringify(i))) : []);
    return [[id, {
      failing: named(output.failingTests), unstable: named(output.unstable), unchecked: named(output.unchecked),
      removed: named(output.removed), newlySkipped: named(output.newlySkipped),
    }]];
  }));
  return { run, graph, steps, gates, current: current?.step ?? null, totals: cells(RUN_MEASURES, whole.runs[0]!.measures) };
}

async function measures(store: SqliteJournal, a: string | null, b: string | null) {
  const runs = await store.runs();
  const commits = [...new Set(runs.map((r) => r.definitions ?? "unpinned"))].map((id) => ({
    id, runs: runs.filter((r) => (r.definitions ?? "unpinned") === id).length,
  }));
  let chosen: string[] = [];
  let runRows: { group: { [k: string]: string }; sides: (object | null)[] }[];
  let stepRows: typeof runRows;
  if (a && b) {
    const result = await compare(store, a, b).catch((error: Error) => { throw new BadRequest(error.message); });
    chosen = [result.a, result.b];
    runRows = result.runs.map((r) => ({ group: r.group, sides: [r.a, r.b] }));
    stepRows = result.steps.map((r) => ({ group: r.group, sides: [r.a, r.b] }));
  } else {
    const result = await stats(store);
    runRows = result.runs.map((r) => ({ group: r.group, sides: [r.measures] }));
    stepRows = result.steps.map((r) => ({ group: r.group, sides: [r.measures] }));
  }
  const workflows = runRows.map(({ group, sides }) => ({
    workflow: group.workflow!,
    runs: sides.map((m) => (m as { runs: number } | null)?.runs ?? 0),
    measures: sides.map((m) => cells(RUN_MEASURES, m)),
    steps: stepRows.filter((s) => s.group.workflow === group.workflow)
      .map((s) => ({ step: s.group.step!, measures: s.sides.map((m) => cells(STEP_MEASURES, m)) })),
  }));
  return { commits, chosen, workflows };
}

/** A request handler for the page, for any server bound to loopback. */
export function viewHandler(options: { dataDir: string }) {
  const dataDir = resolve(options.dataDir);
  const path = join(dataDir, "journal.sqlite");
  const artifacts = new Artifacts(dataDir);
  let store: SqliteJournal | undefined;
  // Null until the first run has made the journal.
  const journal = () => (store ??= existsSync(path) ? new SqliteJournal(path, Date.now, { readOnly: true }) : undefined) ?? null;

  const data = async (url: URL): Promise<unknown> => {
    const open = journal();
    if (url.pathname === "/api/health") {
      const health = readHealth(dataDir);
      const counts = open ? await queue(open) : { queued: 0, running: 0, waiting: 0 };
      return { line: healthLine(counts, health, Date.now()), failing: (health?.polls ?? []).filter((p) => p.lastError || p.tickets?.length).map((p) => p.project), health, queue: counts };
    }
    if (url.pathname === "/api/runs") return open ? runList(open) : [];
    if (url.pathname === "/api/measures") {
      return open ? measures(open, url.searchParams.get("a"), url.searchParams.get("b")) : { commits: [], chosen: [], workflows: [] };
    }
    const run = /^\/api\/runs\/([\w-]+)$/.exec(url.pathname);
    if (run && open) return runView(open, artifacts, run[1]!);
    throw new NotFound("not found");
  };

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
      });
      response.end(request.method === "HEAD" ? undefined : body);
    };
    const json = (status: number, value: unknown) => send(status, "application/json; charset=utf-8", JSON.stringify(value));
    try {
      // Another site's name that resolves to 127.0.0.1 must not read the journal.
      const host = (request.headers.host ?? "").replace(/:\d+$/, "");
      if (host !== "127.0.0.1" && host !== "localhost") return json(403, { error: "unknown host" });
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "this page is read-only" });
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const file = FILES[url.pathname];
      if (file) return send(200, file[1], await readFile(new URL(`../page/${file[0]}`, import.meta.url), "utf8"));
      json(200, await data(url));
    } catch (error) {
      const status = error instanceof NotFound ? 404 : error instanceof BadRequest ? 400 : 500;
      json(status, { error: (error as Error).message });
    }
  };
}

export async function serveView(options: { dataDir: string; port?: number }): Promise<{ url: string; server: Server }> {
  const server = createServer(viewHandler(options));
  await new Promise<void>((done, failed) => {
    server.once("error", failed);
    server.listen(options.port ?? 0, "127.0.0.1", done);
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, server };
}
