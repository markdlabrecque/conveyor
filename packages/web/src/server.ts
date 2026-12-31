// The web page: the tickets in progress, the metrics and the log of runs, answered
// from the journal and the kernel's stats. The journal is opened read-only. The
// one request that changes anything is the approval of a waiting plan, which the
// caller applies after this has established who asks. The page's Ask panel posts
// to the Ask agent's addresses, which `convey serve` answers beside these.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  bothNames,
  Artifacts, diagnose, factoryVersion, formatMetric, healthLine, isVersionId, loadDefinitions, pageOrigin, queue, readHealth, runFigures, runKind, SqliteJournal, standing, stats, ticketMatches, versionFiles, versionSavedAt,
  type Loaded, type Bundle, type Manifest, type RunRow,
} from "@conveyor/kernel";
import { APPLE_TOUCH_ICON } from "./icon.ts";
import { tailscaleLogin } from "./identity.ts";
import { layout } from "./layout.ts";
import { demoNow } from "./demo.ts";
import { eventsCache, runList } from "./events.ts";
import { now, nowCache, type Now } from "./now.ts";
import { workflowList, type WorkflowList } from "./workflows.ts";

const FILES: { [path: string]: [string, string] } = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/now.js": ["now.js", "text/javascript; charset=utf-8"],
  "/belt.js": ["belt.js", "text/javascript; charset=utf-8"],
  "/metrics.js": ["metrics.js", "text/javascript; charset=utf-8"],
  "/clutter.js": ["clutter.js", "text/javascript; charset=utf-8"],
  "/contents.js": ["contents.js", "text/javascript; charset=utf-8"],
  "/events.js": ["events.js", "text/javascript; charset=utf-8"],
  "/diagnosis.js": ["diagnosis.js", "text/javascript; charset=utf-8"],
  "/workflows.js": ["workflows.js", "text/javascript; charset=utf-8"],
  "/flowchart.js": ["flowchart.js", "text/javascript; charset=utf-8"],
  "/ask.js": ["ask.js", "text/javascript; charset=utf-8"],
  "/answer.js": ["answer.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/theme.js": ["theme.js", "text/javascript; charset=utf-8"],
  "/polish.js": ["polish.js", "text/javascript; charset=utf-8"],
  "/scroll.js": ["scroll.js", "text/javascript; charset=utf-8"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
};
/** The fonts the page's own stylesheet names. They are binary, so they are read as bytes. */
const FONTS: { [path: string]: string } = {
  "/fonts/fraunces-latin-opsz-normal.woff2": "fraunces-latin-opsz-normal.woff2",
  "/fonts/instrument-sans-latin-wght-normal.woff2": "instrument-sans-latin-wght-normal.woff2",
};

const RUN_METRICS = [
  "deliveryRate", "mergedRate", "peopleCommitRate", "revisions", "verifyFirstTryRate", "fixRounds", "ruleBlocks", "unstableGates", "reviewBlockRate",
  "costUsd", "inputTokens", "outputTokens", "durationMs", "gateWaitMs",
] as const;
const STEP_METRICS = ["durationMs", "costUsd", "inputTokens", "outputTokens", "gateWaitMs"] as const;

class NotFound extends Error {}
class BadRequest extends Error {}

type Metrics = { [name: string]: number | null };
/** A metric's number, for a bar's length, and its text as `convey stats` prints it. */
const cells = (names: readonly string[], metrics: object | null) =>
  Object.fromEntries(names.map((name) => {
    const value = metrics ? (metrics as Metrics)[name]! : null;
    return [name, { value, text: formatMetric(name, value) }];
  }));

const inProgress = (step: { status: string }) => step.status === "running" || step.status === "waiting";
/** The step an unfinished run is at; only those runs' events are read. */
const currentStep = async (store: SqliteJournal, run: RunRow) =>
  run.finishedAt === null ? standing(await store.events(run.runId)).current : null;

async function runView(store: SqliteJournal, artifacts: Artifacts, key: string) {
  // A ticket id, new or from before `convey tickets migrate`, gives that ticket's newest run.
  const run = await store.run(key) ?? (await store.runs()).filter((r) => ticketMatches(r, key)).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!run) throw new NotFound(`run "${key}" does not exist`);
  const runId = run.runId;
  const events = await store.events(runId);
  const manifest: Manifest = events[0]!.payload.manifest;
  const bundle: Bundle = JSON.parse(await artifacts.read(runId, manifest.bundle));
  const rows = await store.steps(runId);
  const figures = await stats(store, ["step"], { run: runId });
  const whole = await stats(store, ["workflow"], { run: runId });
  const current = await currentStep(store, run);
  const graph = layout(bundle.workflow);
  const steps = Object.fromEntries(Object.keys(bundle.workflow.steps).map((id) => {
    const visits = rows.filter((r) => r.step === id);
    const last = visits.at(-1);
    const metrics = figures.steps.find((r) => r.group.step === id)?.metrics;
    return [id, {
      // A run that ended mid-step leaves its step row unfinished.
      status: !last ? "not reached" : run.finishedAt !== null && inProgress(last) ? "stopped" : last.status,
      executions: metrics?.executions ?? 0,
      startedAt: current?.step === id ? current.startedAt : null,
      metrics: cells(STEP_METRICS, metrics ?? null),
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
  // What happened and a possible fix, as the ticket comment says them; null for a run that did not stop short.
  const diagnosis = run.finishedAt !== null ? diagnose(events) : null;
  return { run, diagnosis, graph, steps, gates, current: current?.step ?? null, totals: cells(RUN_METRICS, whole.runs[0]!.metrics) };
}

const git = promisify(execFile);
/** Lines `git` prints in the factory repository, or null when it cannot say. */
const gitLines = (factory: string | undefined, args: string[]) =>
  factory === undefined ? Promise.resolve(null)
    : git("git", ["-C", factory, ...args]).then(({ stdout }) => stdout.split("\n").filter(Boolean), () => null);
/** Only a commit id goes to git, so that nothing recorded can be read as an option. */
const isCommit = (id: string) => /^[0-9a-f]{7,64}$/.test(id);
const commitOf = (run: { definitions: string | null }) => run.definitions ?? "unpinned";
/** A revision changes a merge request that is already open; every other workflow takes a new ticket. */
const kindOf = (workflow: string) => (runKind(workflow) === "new" ? "new" : "revision");

/** A commit's time and subject never change, so git is asked once. */
const commitLines = new Map<string, string>();
async function commitLine(factory: string | undefined, id: string) {
  const key = `${factory} ${id}`;
  const line = commitLines.get(key) ?? (isCommit(id) ? (await gitLines(factory, ["log", "-1", "--format=%ct%x09%s", id, "--"]))?.[0] : undefined);
  if (line) commitLines.set(key, line);
  return line;
}

/**
 * The definitions versions that have runs, numbered oldest first: a commit by its commit time, a plain folder's saved
 * version by when it was first saved, and either by its first run when that is not known.
 */
async function versions(runs: RunRow[], factory: string | undefined, dataDir: string) {
  const found = await Promise.all([...Map.groupBy(runs, commitOf)].map(async ([id, ran]) => {
    const first = Math.min(...ran.map((r) => r.createdAt));
    if (isVersionId(id)) return { id, at: await versionSavedAt(dataDir, id) ?? first, subject: null };
    const line = await commitLine(factory, id);
    const [seconds, ...subject] = line?.split("\t") ?? [];
    return { id, at: seconds ? Number(seconds) * 1000 : first, subject: line ? subject.join("\t") : null };
  }));
  return found.sort((x, y) => x.at - y.at).map((version, index) => ({ ...version, number: index + 1 }));
}

/** What the commits between two versions say they did, and which of the factory's own files differ. Saved versions have no commits. */
async function changes(factory: string | undefined, dataDir: string, older: string, newer: string) {
  if (older !== newer && isVersionId(older) && isVersionId(newer)) {
    return { commits: null, files: await versionFiles(dataDir, older, newer, factory).catch(() => null) };
  }
  if (older === newer || !isCommit(older) || !isCommit(newer)) return { commits: null, files: null };
  return {
    commits: await gitLines(factory, ["log", "--format=%s", `${older}..${newer}`, "--"]),
    files: await gitLines(factory, ["diff", "--name-only", older, newer, "--", "factory"]),
  };
}

interface Asked { project: string | null; kind: string; older: string | null; newer: string | null }

/** Every number here is counted by the kernel, as `convey stats` counts it, over the runs the filters leave. */
async function metrics(store: SqliteJournal, factory: string | undefined, dataDir: string, asked: Asked) {
  const all = await store.runs();
  const projects = [...new Set(all.map((r) => r.project))].sort();
  // No project chosen, or one with no runs: the page shows its picker, so nothing is counted.
  if (asked.project === null || (asked.project && !all.some((r) => bothNames(asked.project!).includes(r.project)))) {
    return { total: all.length, projects, project: null };
  }
  const project: string = asked.project;
  const known = await versions(all, factory, dataDir);
  const pick = (given: string | null, fallback: number) => {
    if (given === null) return known.at(fallback)?.id ?? known.at(-1)?.id ?? null;
    if (!known.some((v) => v.id === given)) throw new BadRequest(`no runs at definitions commit "${given}"`);
    return given;
  };
  const [older, newer] = [pick(asked.older, -2), pick(asked.newer, -1)];
  const where = (run: RunRow) => (!project || bothNames(project).includes(run.project)) && kindOf(run.workflow) === asked.kind;
  const over = async (filter: (run: RunRow) => boolean) => cells(RUN_METRICS, (await stats(store, [], { where: filter })).runs[0]?.metrics ?? null);
  const side = async (commit: string | null) => {
    const ran = all.filter((r) => where(r) && commitOf(r) === commit);
    return { id: commit, runs: ran.length, tickets: [...new Set(ran.map((r) => `${r.ticket} (${r.project})`))], metrics: await over((r) => where(r) && commitOf(r) === commit) };
  };
  return {
    projects,
    project,
    kind: asked.kind,
    total: all.length,
    versions: known,
    runs: await runFigures(store, { where }),
    metrics: await over(where),
    steps: (await stats(store, ["workflow", "step"], { where })).steps
      .map((row) => ({ workflow: row.group.workflow!, step: row.group.step!, metrics: cells(STEP_METRICS, row.metrics) })),
    compare: { older: await side(older), newer: await side(newer), ...(await changes(factory, dataDir, older!, newer!)) },
  };
}

/** Approves waiting plans for people who ask from the page. It decides whether a person may; `identity` is their Tailscale login. */
export interface Approvals {
  offer(runId: string, identity: string): Promise<{ plan: string; allows: string[] } | null>;
  /** Null when the approval was applied. */
  approve(runId: string, plan: string, identity: string): Promise<{ refused: 403 | 409; reason: string } | null>;
}

export interface ViewOptions {
  dataDir: string;
  factory?: string;
  allowHost?: string | null;
  gitlabUrl?: string;
  /** Without it the page approves nothing. */
  approvals?: Approvals;
  /** The user Tailscale's daemon runs as, whose connections alone may say who is asking. Root when not set. */
  proxyUid?: number;
  /** Off unless set: /api/now then shows made-up tickets under the registered projects, and approves nothing. */
  demo?: boolean;
  /** The service's current definitions, its plain folder's last good version; the factory's files are read when not given. */
  definitions?: () => Promise<Loaded>;
}

/** A request's JSON body, or null when it is not a small JSON object. */
async function body(request: IncomingMessage): Promise<{ [key: string]: unknown } | null> {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") return null;
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) {
    text += chunk;
    if (text.length > 1000) return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value as { [key: string]: unknown } : null;
  } catch {
    return null;
  }
}

/** A request handler for the page, for any server bound to loopback. It answers to loopback names, and to `allowHost` when one is given. */
export function viewHandler(options: ViewOptions) {
  const dataDir = resolve(options.dataDir);
  const path = join(dataDir, "journal.sqlite");
  const artifacts = new Artifacts(dataDir);
  const seen = nowCache();
  const runsSeen = eventsCache();
  let store: SqliteJournal | undefined;
  // Null until the first run has made the journal.
  const journal = () => (store ??= existsSync(path) ? new SqliteJournal(path, Date.now, { readOnly: true }) : undefined) ?? null;

  const whoAsks = (request: IncomingMessage) => tailscaleLogin(request, options.allowHost, options.proxyUid ?? 0);

  /** The tickets in progress, with the plans the person asking may approve. */
  const inProgressFor = async (open: SqliteJournal, request: IncomingMessage) => {
    const read = await now(open, artifacts, seen, options.gitlabUrl ?? "https://gitlab.com");
    const identity = options.approvals && await whoAsks(request);
    if (!identity) return read;
    for (const ticket of read.tickets.filter((t) => t.state === "plan")) {
      // A project's definitions that cannot be read take the button away, not the page.
      const offer = await options.approvals!.offer(ticket.runId, identity).catch(() => null);
      if (offer) ticket.approve = offer;
    }
    return read;
  };

  // Loading runs the factory's files, so the list is kept until the factory's HEAD, or a plain folder's files, change.
  let listed: { commit: string; list: Promise<WorkflowList> } | undefined;
  const workflows = async (factory: string) => {
    if (options.definitions) {
      const loaded = await options.definitions();
      const commit = loaded.commit ?? "";
      if (listed?.commit !== commit) listed = { commit, list: Promise.resolve(workflowList(loaded.definitions)) };
      return listed.list;
    }
    const commit = await factoryVersion(factory);
    if (listed?.commit !== commit) listed = { commit, list: loadDefinitions(factory, { commit, data: dataDir }).then((loaded) => workflowList(loaded.definitions)) };
    const mine = listed;
    return mine.list.catch((error) => {
      if (listed === mine) listed = undefined;
      throw error;
    });
  };

  // Made once per start, so the made-up tickets do not reshuffle on each read; remade if the projects could not be loaded.
  let demo: Promise<Now> | undefined;
  const demoTickets = () => {
    const mine = demo ??= (async () => demoNow(options.factory ? (await workflows(options.factory)).projects.map((p) => p.id) : []))();
    return mine.catch((error) => {
      if (demo === mine) demo = undefined;
      throw error;
    });
  };

  const data = async (url: URL, request: IncomingMessage): Promise<unknown> => {
    const open = journal();
    if (url.pathname === "/api/health") {
      const health = readHealth(dataDir);
      const counts = open ? await queue(open) : { queued: 0, running: 0, waiting: 0 };
      return { line: healthLine(counts, health, Date.now()), failing: (health?.polls ?? []).filter((p) => p.lastError || p.tickets?.length).map((p) => p.project), health, queue: counts };
    }
    if (url.pathname === "/api/runs") return open ? runList(open, runsSeen, Date.now()) : [];
    if (url.pathname === "/api/now") {
      if (options.demo) return demoTickets();
      return open ? inProgressFor(open, request) : { tickets: [], usual: [], lastMerged: null };
    }
    if (url.pathname === "/api/metrics") {
      const asked = url.searchParams;
      return open ? metrics(open, options.factory, dataDir, {
        project: asked.get("project"), kind: asked.get("kind") === "revision" ? "revision" : "new",
        older: asked.get("older"), newer: asked.get("newer"),
      }) : { total: 0 };
    }
    if (url.pathname === "/api/workflows") return options.factory ? workflows(options.factory) : { projects: [], loadErrors: [] };
    const run = /^\/api\/runs\/([\w-]+)$/.exec(url.pathname);
    if (run && open) return runView(open, artifacts, run[1]!);
    throw new NotFound("not found");
  };

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const send = (status: number, type: string, body: string | Buffer) => {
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
      const page = pageOrigin(request.headers.host, options.allowHost);
      if (!page) return json(403, { error: "unknown host" });
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "POST" && url.pathname === "/api/approve" && options.demo) {
        return json(409, { error: "This is a demo: made-up plans cannot be approved, and nothing was." });
      }
      if (request.method === "POST" && url.pathname === "/api/approve" && options.approvals) {
        // Only the page itself may ask: another site's page sends its own origin.
        if (request.headers.origin !== page) return json(403, { error: "Only this page, opened through Tailscale Serve, may approve." });
        const identity = await whoAsks(request);
        if (!identity) return json(403, { error: "Tailscale Serve did not say who is asking, so nothing was approved." });
        const asked = await body(request);
        if (typeof asked?.runId !== "string" || typeof asked.plan !== "string") return json(400, { error: "an approval names a run and a plan, as JSON" });
        const refusal = await options.approvals.approve(asked.runId, asked.plan, identity);
        return refusal ? json(refusal.refused, { error: refusal.reason }) : json(200, { approved: true });
      }
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "this page is read-only" });
      if (url.pathname === "/apple-touch-icon.png") return send(200, "image/png", APPLE_TOUCH_ICON);
      const file = FILES[url.pathname];
      const font = FONTS[url.pathname];
      if (font) return send(200, "font/woff2", await readFile(new URL(`../page/fonts/${font}`, import.meta.url)));
      if (file) return send(200, file[1], await readFile(new URL(`../page/${file[0]}`, import.meta.url), "utf8"));
      json(200, await data(url, request));
    } catch (error) {
      const status = error instanceof NotFound ? 404 : error instanceof BadRequest ? 400 : 500;
      json(status, { error: (error as Error).message });
    }
  };
}

export async function serveView(options: ViewOptions & { port?: number }): Promise<{ url: string; server: Server }> {
  const server = createServer(viewHandler(options));
  await new Promise<void>((done, failed) => {
    server.once("error", failed);
    server.listen(options.port ?? 0, "127.0.0.1", done);
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, server };
}
