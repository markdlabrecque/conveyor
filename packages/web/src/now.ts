// The tickets in progress, one entry each, read from the journal alone. A ticket is
// in progress from when Conveyor takes it until its pull or merge request is merged
// or closed; a stopped one stays until it is started again or closed, and a
// cancelled one leaves. The page places each at its station and draws it.
import type { Artifacts, Bundle, Event, GateRow, Manifest, RunRow, SqliteJournal, StepRow } from "@conveyor/kernel";
import { CAP_REASON, hashOf, projectTicketNumber } from "@conveyor/kernel";

/** The stations of the line, in order. */
export const STATIONS = ["In line", "Plan", "Your answer", "Build", "Check", "Review", "Pull request"] as const;
const LINE = 0, PLAN = 1, YOU = 2, BUILD = 3, CHECK = 4, REVIEW = 5, PULL = 6;

/** Where every step of every workflow sits on the line. */
export const STEP_STATIONS: { [step: string]: number } = {
  baseline: PLAN, plan: PLAN, refine: PLAN, replan: PLAN,
  clarify: YOU, approve: YOU, protect: YOU, protectCheck: YOU,
  implement: BUILD, merge: BUILD, revise: BUILD,
  verify: CHECK, fix: CHECK, browse: CHECK, fixBrowse: CHECK, recheckBrowse: CHECK,
  writeChecks: CHECK, checks: CHECK, fixChecks: CHECK, recheckChecks: CHECK,
  review: REVIEW, rework: REVIEW, recheck: REVIEW, rebrowse: REVIEW, fixRebrowse: REVIEW, recheckRebrowse: REVIEW,
  rechecks: REVIEW, fixRechecks: REVIEW, recheckRechecks: REVIEW,
  // The newest target branch is merged in after the review.
  update: REVIEW, remerged: REVIEW, mend: REVIEW, rereview: REVIEW,
  deliver: PULL,
};
/** A step a project's own workflow adds is taken for building. */
const stationOf = (step: string): number => STEP_STATIONS[step] ?? BUILD;
/** What a run at each station is doing. */
const WORKING = ["line", "planning", "planning", "building", "checking", "reviewing", "delivering"] as const;

/** `line`, `held`, `paused` and the working states wait on Conveyor; the rest wait on a person. */
export type NowState =
  | "line" | "approved" | "held" | "paused" | "planning" | "building" | "checking" | "reviewing" | "delivering"
  | "plan" | "question" | "protected" | "stop" | "conflict" | "checks" | "pr";

export interface NowTicket {
  project: string;
  ticket: string;
  title: string;
  state: NowState;
  /** An index into STATIONS. */
  station: number;
  step: string | null;
  /** The revision under way, or null. */
  revision: number | null;
  /** The run whose page shows this state. */
  runId: string;
  startedAt: number;
  /** When the ticket came to be in this state. */
  since: number;
  /** When a paused ticket goes on. */
  resumeAt: number | null;
  /** The plan to approve, the question asked, or why it stopped. */
  text: string | null;
  forge: "github" | "gitlab" | null;
  issueUrl: string | null;
  change: { url: string; number: string | null } | null;
  /** A waiting plan, to review on the Plans page; `id` is the one POST /api/approve checks. */
  plan?: NowPlan;
  /** Set for a waiting plan the person reading may approve here. */
  approve?: { plan: string; allows: string[] };
  /** Set on a made-up ticket of demo mode. */
  demo?: true;
}

export interface NowPlan { id: string; summary: string; steps: string[]; files: string[]; risks: string[] }

export interface Now {
  tickets: NowTicket[];
  /** The middle time a finished ticket spent at each station, in milliseconds. */
  usual: (number | null)[];
  lastMerged: { project: string; ticket: string; at: number } | null;
  /** Set while demo mode is on: every ticket is made up. */
  demo?: true;
}

interface Known { manifest: Manifest; project: Bundle["project"] | null }
/** What a delivered or finished run came to, kept once it can no longer change. */
interface Ended { finishedAt: number; times: (number | null)[]; mergedAt: number | null }

/** Kept between requests: manifests never change, and neither does a merged or closed run. */
export interface NowCache { known: Map<string, Known>; ended: Map<string, Ended> }
export const nowCache = (): NowCache => ({ known: new Map(), ended: new Map() });

const isRevision = (run: RunRow) => run.workflow.startsWith("revise-");
const stopped = (run: RunRow) => run.state === "needs_person" || run.state === "failed";
const short = (text: unknown) => (typeof text === "string" && text ? (text.length > 420 ? `${text.slice(0, 420)}…` : text) : null);
const firstLine = (text: string | null) => short(text?.split("\n")[0]);

async function known(store: SqliteJournal, artifacts: Artifacts, cache: NowCache, runId: string, events?: Event[]): Promise<Known> {
  let found = cache.known.get(runId);
  if (!found) {
    const manifest: Manifest = (events ?? await store.events(runId))[0]!.payload.manifest;
    // `convey clean` removes an old run's files; the ticket is then drawn without its links.
    const project = await artifacts.read(runId, manifest.bundle).then((text) => (JSON.parse(text) as Bundle).project, () => null);
    cache.known.set(runId, (found = { manifest, project }));
  }
  return found;
}

/**
 * The forge a run's ticket came from, or null for a ticket no poll follows. The project's tracker says which forge; a run
 * whose project files were cleaned keeps only an old GH-n or GL-n id's forge.
 */
export function tracked(ticket: string, project: Bundle["project"] | null): { forge: "github" | "gitlab"; number: string; repository: string | null } | null {
  if (!project) {
    const [, prefix, number] = /^(GH|GL)-([1-9]\d*)$/.exec(ticket) ?? [];
    return number ? { forge: prefix === "GH" ? "github" : "gitlab", number, repository: null } : null;
  }
  const kind = project.tracker?.kind;
  // A project with a local forge, or none, is not polled.
  if (kind !== "github" && kind !== "gitlab") return null;
  const number = projectTicketNumber(ticket, project);
  if (number === null) return null;
  const repository = project.tracker?.repository;
  return { forge: kind, number: String(number), repository: typeof repository === "string" ? repository : null };
}

/** The page of the issue a run's ticket came from, or null when its repository is not known. */
export const issueLink = (source: ReturnType<typeof tracked>, gitlabUrl: string): string | null => !source?.repository ? null
  : source.forge === "github" ? `https://github.com/${source.repository}/issues/${source.number}`
  : `${gitlabUrl.replace(/\/+$/, "")}/${source.repository}/-/issues/${source.number}`;

function changeOf(events: Event[]): NowTicket["change"] {
  const url = (events.findLast((e) => e.type === "step.finished" && e.payload.kind === "deliver" && e.payload.status === "succeeded")
    ?.payload.output as { url?: string } | undefined)?.url;
  return url ? { url, number: /(\d+)$/.exec(url)?.[1] ?? null } : null;
}

type Position = Pick<NowTicket, "state" | "station" | "step" | "since" | "resumeAt" | "text" | "plan">;
const strings = (value: unknown): string[] => (Array.isArray(value) && value.every((v) => typeof v === "string") ? value : []);

/** Where a run that has not ended stands. */
function live(run: RunRow, events: Event[], steps: StepRow[], gates: GateRow[]): Position {
  const at = (state: NowState, station: number, step: string | null, since: number, text: string | null = null, resumeAt: number | null = null): Position =>
    ({ state, station, step, since, text, resumeAt });
  const output = (names: string[]) =>
    steps.filter((s) => names.includes(s.step) && s.status === "succeeded").at(-1)?.output as
      { summary?: string; question?: string; steps?: unknown; files?: unknown; risks?: unknown } | null | undefined;
  const open = gates.find((g) => g.answeredAt === null);
  if (open) {
    const plan = output(["plan", "refine", "replan"]);
    if (open.step === "approve") {
      // The same id as planId in trackers/src/intake.ts, which POST /api/approve checks.
      const id = hashOf({ run: run.runId, step: open.step, visit: open.visit, question: open.question }).slice(0, 10);
      const summary = plan?.summary ?? open.question;
      return { ...at("plan", YOU, open.step, open.openedAt, short(summary)),
        plan: { id, summary, steps: strings(plan?.steps), files: strings(plan?.files), risks: strings(plan?.risks) } };
    }
    if (open.step === "clarify") return at("question", YOU, open.step, open.openedAt, short(plan?.question ?? open.question));
    return at("protected", YOU, open.step, open.openedAt, short(open.question));
  }
  const started = steps.toSorted((a, b) => a.startedAt - b.startedAt);
  const last = started.at(-1);
  if (run.state === "parked") {
    const parked = events.findLast((e) => e.type === "run.parked")!;
    const step = String(parked.payload.step ?? last?.step ?? "");
    return at("paused", stationOf(step), step, parked.at, firstLine(run.reason), run.resumeAt ?? null);
  }
  if (run.state === "queued" && run.reason?.startsWith(CAP_REASON)) {
    return at("held", LINE, null, events.findLast((e) => e.type === "run.held")!.at, run.reason);
  }
  // Answered, and not yet taken up again: the engine still calls the run waiting.
  const answered = gates.filter((g) => g.answeredAt !== null).sort((a, b) => a.answeredAt! - b.answeredAt!).at(-1);
  if (run.state === "waiting" && answered) {
    const approved = answered.step === "approve" && answered.choice === "approve";
    const next = approved ? BUILD : answered.step === "protect" ? CHECK : answered.step === "protectCheck" ? REVIEW : PLAN;
    return at(approved ? "approved" : "line", next, null, answered.answeredAt!);
  }
  if (run.state === "queued") {
    const retried = events.findLast((e) => e.type === "run.retried");
    return at("line", LINE, null, retried?.at ?? run.createdAt);
  }
  const current = started.findLast((s) => s.status === "running" || s.status === "waiting");
  const step = current ?? last;
  // Before its first step a run is provisioning; between two it is at the one it finished.
  const station = step ? stationOf(step.step) : isRevision(run) ? BUILD : PLAN;
  const since = current?.startedAt ?? last?.finishedAt ?? events.findLast((e) => e.type === "run.started" || e.type === "run.resumed")?.at ?? run.createdAt;
  return at(station === YOU || station === LINE ? "planning" : WORKING[station]!, station === YOU ? PLAN : station, step?.step ?? null, since);
}

/** A run that stopped short, at the step it got to. */
const stop = (run: RunRow, steps: StepRow[]): Position => {
  const last = steps.toSorted((a, b) => a.startedAt - b.startedAt).at(-1);
  return { state: "stop", station: last ? stationOf(last.step) : LINE, step: last?.step ?? null, since: run.finishedAt!, resumeAt: null, text: firstLine(run.reason) };
};

/** A delivered change request with no revision under way: what a person has to do about it. */
function delivered(base: RunRow, events: Event[], revisions: RunRow[], stepsOf: (runId: string) => StepRow[]): Position & { runId: string } {
  const observed = events.findLast((e) => e.type === "change.observed");
  const done = revisions.filter((r) => r.state === "delivered");
  const newest = revisions.filter((r) => !r.workflow.endsWith("catch-up")).at(-1);
  if (newest && stopped(newest) && !done.some((r) => r.createdAt > newest.createdAt) && !(observed && observed.at > newest.finishedAt!)) {
    return { ...stop(newest, stepsOf(newest.runId)), runId: newest.runId };
  }
  // A conflict or failed check told to the ticket clears on a later revision or a person's newer commit.
  const problems = events.filter((e) => e.type === "change.reported"
    && !(observed && observed.seq > e.seq) && !done.some((r) => r.finishedAt! > e.at));
  const problem = problems.find((e) => e.payload.kind === "conflict") ?? problems.at(-1);
  const at = (state: NowState, since: number): Position & { runId: string } =>
    ({ state, station: PULL, step: null, since, resumeAt: null, text: null, runId: base.runId });
  if (problem) return at(problem.payload.kind === "conflict" ? "conflict" : "checks", problem.at);
  return at("pr", Math.max(base.finishedAt!, ...done.map((r) => r.finishedAt!)));
}

/** The time a delivered run spent at each station before the change request, and how long that stayed open. */
function times(run: RunRow, steps: StepRow[], gates: GateRow[], mergedAt: number | null): (number | null)[] {
  const spent: (number | null)[] = STATIONS.map(() => null);
  const add = (station: number, ms: number) => (spent[station] = (spent[station] ?? 0) + ms);
  const first = Math.min(...steps.map((s) => s.startedAt));
  if (Number.isFinite(first)) add(LINE, first - run.createdAt);
  for (const s of steps) {
    const station = stationOf(s.step);
    if (station !== YOU && station !== PULL && s.finishedAt !== null) add(station, s.finishedAt - s.startedAt);
  }
  for (const g of gates) if (g.answeredAt !== null) add(YOU, g.answeredAt - g.openedAt);
  if (mergedAt !== null) add(PULL, mergedAt - run.finishedAt!);
  return spent;
}

const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
};

export async function now(store: SqliteJournal, artifacts: Artifacts, cache: NowCache, gitlabUrl: string): Promise<Now> {
  const [runs, allSteps, allGates] = [await store.runs(), await store.steps(), await store.gates()];
  const steps = Map.groupBy(allSteps, (s) => s.runId);
  const gates = Map.groupBy(allGates, (g) => g.runId);
  const stepsOf = (runId: string) => steps.get(runId) ?? [];
  const tickets: NowTicket[] = [];
  const finished: Ended[] = [];
  let lastMerged: Now["lastMerged"] = null;

  for (const all of Map.groupBy(runs.toSorted((a, b) => a.createdAt - b.createdAt), (r) => `${r.project}\n${r.ticket}`).values()) {
    // Earlier runs of a ticket count only towards the usual times.
    const firsts = all.filter((r) => !isRevision(r));
    for (const run of firsts) {
      if (run.state !== "delivered") continue;
      let ended = cache.ended.get(run.runId);
      if (!ended || ended.finishedAt !== run.finishedAt) {
        const events = await store.events(run.runId);
        const outcome = events.findLast((e) => e.type === "change.outcome");
        const mergedAt = outcome?.payload.state === "merged" ? outcome.at : null;
        ended = { finishedAt: run.finishedAt!, times: times(run, stepsOf(run.runId), gates.get(run.runId) ?? [], mergedAt), mergedAt };
        // Without an outcome the change request is still open, and is looked at again.
        if (outcome) cache.ended.set(run.runId, ended);
      }
      finished.push(ended);
      if (ended.mergedAt !== null && ended.mergedAt > (lastMerged?.at ?? 0)) lastMerged = { project: run.project, ticket: run.ticket, at: ended.mergedAt };
    }

    // The newest run that is not a revision is the ticket's; its time counts from there.
    const base = firsts.at(-1);
    if (!base || base.state === "cancelled" || cache.ended.has(base.runId) && base.state === "delivered") continue;
    const revisions = all.filter((r) => isRevision(r) && r.createdAt >= base.createdAt && r.state !== "cancelled");
    const events = await store.events(base.runId);
    const { manifest, project } = await known(store, artifacts, cache, base.runId, events);
    const source = tracked(base.ticket, project);
    const underWay = revisions.findLast((r) => r.finishedAt === null);
    let position: Position & { runId: string };
    let revision: number | null = null;
    if (base.finishedAt === null) {
      position = { ...live(base, events, stepsOf(base.runId), gates.get(base.runId) ?? []), runId: base.runId };
    } else if (!source) {
      // Nothing follows this ticket, so nothing would ever take it off the page once its run has ended.
      continue;
    } else if (stopped(base)) {
      const end = events.findLastIndex((e) => e.type === "run.finished");
      if (events.slice(end).some((e) => e.type === "ticket.closed")) continue;
      position = { ...stop(base, stepsOf(base.runId)), runId: base.runId };
    } else if (underWay) {
      const its = await store.events(underWay.runId);
      position = { ...live(underWay, its, stepsOf(underWay.runId), gates.get(underWay.runId) ?? []), runId: underWay.runId };
      const revise = (await known(store, artifacts, cache, underWay.runId, its)).manifest.ticket.revise;
      if (revise && !revise.catchUp) revision = revise.round;
    } else position = delivered(base, events, revisions, stepsOf);

    const issueUrl = issueLink(source, gitlabUrl);
    tickets.push({
      project: base.project, ticket: base.ticket, title: manifest.ticket.title, ...position, revision,
      startedAt: base.createdAt, forge: source?.forge ?? null, issueUrl, change: changeOf(events),
    });
  }

  return {
    tickets: tickets.sort((a, b) => a.since - b.since),
    usual: STATIONS.map((_, station) => median(finished.flatMap((f) => f.times[station] ?? []))),
    lastMerged,
  };
}
