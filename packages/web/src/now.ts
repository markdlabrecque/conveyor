// The tickets in progress, one entry each, read from the journal alone. A ticket is
// in progress from when Conveyor takes it until its pull or merge request is merged
// or closed; a stopped one stays until it is started again or closed, and a
// cancelled one leaves. The page places each at its station and draws it.
import type { Artifacts, Bundle, Diagnosis, Event, GateRow, HoldCause, Link, Manifest, RunRow, RunStanding, SqliteJournal, StepRow } from "@conveyor/kernel";
import { bothNames, diagnose, LINKS_RUN, openLinks, planId, projectTicketNumber, runKind, standing, waitsFor } from "@conveyor/kernel";

/** The stations of the line, in order. */
export const STATIONS = ["In line", "Plan", "Your answer", "Build", "Check", "Review", "Pull request"] as const;
const LINE = 0, PLAN = 1, YOU = 2, BUILD = 3, CHECK = 4, REVIEW = 5, PULL = 6;

/** Where every step of every workflow sits on the line. */
export const STEP_STATIONS: { [step: string]: number } = {
  baseline: PLAN, preflight: PLAN, plan: PLAN, refine: PLAN, replan: PLAN,
  clarify: YOU, approve: YOU, protect: YOU, protectCheck: YOU,
  implement: BUILD, merge: BUILD, revise: BUILD,
  verify: CHECK, fix: CHECK, browse: CHECK, fixBrowse: CHECK, recheckBrowse: CHECK,
  writeChecks: CHECK, checks: CHECK, fixChecks: CHECK, recheckChecks: CHECK,
  review: REVIEW, rework: REVIEW, recheck: REVIEW, rebrowse: REVIEW, fixRebrowse: REVIEW, recheckRebrowse: REVIEW,
  rechecks: REVIEW, fixRechecks: REVIEW, recheckRechecks: REVIEW,
  // The newest target branch is merged in after the review.
  update: REVIEW, remerged: REVIEW, mend: REVIEW, rereview: REVIEW,
  // A site's security update: the copy, the check and the baseline pictures come first, the update is built, and the
  // pictures after it are judged before its risk is rated.
  // The repair of a failed update sits between the update and its recheck, which share their stations with fix-and-test.
  copy: PLAN, check: PLAN, before: PLAN, repair: REVIEW, after: CHECK, judge: CHECK, verdict: CHECK, risk: REVIEW,
  deliver: PULL,
};
/** A step a project's own workflow adds is taken for building. */
const stationOf = (step: string): number => STEP_STATIONS[step] ?? BUILD;
/** What a run at each station is doing. */
const WORKING = ["line", "planning", "planning", "building", "checking", "reviewing", "delivering"] as const;

/** `line`, `blocked`, `held`, `paused` and the working states wait on Conveyor; the rest wait on a person. */
export type NowState =
  | "line" | "approved" | "blocked" | "held" | "paused" | "planning" | "building" | "checking" | "reviewing" | "delivering"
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
  /** Why a `held` ticket is held: the daily cap, the model being unreachable, or the tickets it waits for. */
  heldBy?: HoldCause;
  /** The plan to approve, the question asked, or why it stopped. */
  text: string | null;
  /** What happened and a possible fix, for a stopped ticket: the ticket comment's own words. */
  diagnosis?: Diagnosis | null;
  forge: "github" | "gitlab" | null;
  issueUrl: string | null;
  change: { url: string; number: string | null } | null;
  /** A waiting plan, to review on the Plans page; `id` is the one POST /api/approve checks. */
  plan?: NowPlan;
  /** Set for a waiting plan the person reading may approve here. */
  approve?: { plan: string; allows: string[] };
  /** Set on a made-up ticket of demo mode. */
  demo?: true;
  /** The tickets this one waits for whose links are open, each with its state on the page. */
  after: { project: string; ticket: string; state: AfterState }[];
  /** How many tickets on the page wait on this one, directly or through others, each counted once. */
  holds: number;
}

/** A blocker's state as a waiting ticket sees it. */
export type AfterState = "stopped" | "needs you" | "building" | "waiting" | "not started";
const NEEDS_YOU: NowState[] = ["plan", "question", "protected", "conflict", "checks", "pr"];
const BUILDING: NowState[] = ["planning", "building", "checking", "reviewing", "delivering"];
const afterState = (state: NowState | undefined): AfterState => state === undefined ? "not started" : state === "stop" ? "stopped"
  : NEEDS_YOU.includes(state) ? "needs you" : BUILDING.includes(state) ? "building" : "waiting";

type Chained = Pick<NowTicket, "project" | "ticket" | "state">;
/** Each ticket with its open blockers (`after`) and how many tickets on the page wait on it (`holds`). */
export function chains<T extends Chained>(tickets: T[], links: Link[]): (T & Pick<NowTicket, "after" | "holds">)[] {
  const key = (project: string, ticket: string) => `${project}\n${ticket}`;
  const entry = (project: string, ticket: string) => tickets.find((t) => t.ticket === ticket && bothNames(project).includes(t.project));
  return tickets.map((t) => {
    const after = waitsFor(links, t.project, t.ticket).map((b) => ({ ...b, state: afterState(entry(b.project, b.ticket)?.state) }));
    // Walk the links backwards, through tickets off the page too, counting each ticket on the page once.
    const seen = new Set([key(t.project, t.ticket)]);
    const counted = new Set<T>([t]);
    const queue = [{ project: t.project, ticket: t.ticket }];
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { project, ticket } = next;
      for (const l of links) {
        if (l.blocker.ticket !== ticket || !bothNames(project).includes(l.blocker.project)) continue;
        if (seen.has(key(l.blocked.project, l.blocked.ticket))) continue;
        seen.add(key(l.blocked.project, l.blocked.ticket));
        const found = entry(l.blocked.project, l.blocked.ticket);
        if (found) counted.add(found);
        queue.push(l.blocked);
      }
    }
    return { ...t, after, holds: counted.size - 1 };
  });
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

const isRevision = (run: RunRow) => runKind(run.workflow) !== "new";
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
  // A ticket kept in a ticket repository of its own is that repository's issue, not the code repository's.
  const repository = project.tracker?.ticketRepository ?? project.tracker?.repository;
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

type Position = Pick<NowTicket, "state" | "station" | "step" | "since" | "resumeAt" | "text" | "plan" | "heldBy" | "diagnosis">;
const strings = (value: unknown): string[] => (Array.isArray(value) && value.every((v) => typeof v === "string") ? value : []);

/** Where a run that has not ended stands, in the page's words. `polled` says a poll follows its ticket. */
function live(run: RunRow, events: Event[], where: RunStanding, polled: boolean, blocked: boolean): Position {
  const at = (state: NowState, station: number, step: string | null, since: number, text: string | null = null, resumeAt: number | null = null): Position =>
    ({ state, station, step, since, text, resumeAt });
  const { gate, hold, answered } = where;
  if (blocked) return at("blocked", LINE, null, hold?.since ?? run.createdAt);
  if (gate) {
    const plan = where.plan?.output as { summary?: string; question?: string; steps?: unknown; files?: unknown; risks?: unknown } | null | undefined;
    if (gate.step === "approve") {
      // The Approve button refuses a plan until a poll has posted it on its ticket (`#pageGate` in intake.ts).
      const posted = events.findLast((e) => e.type === "ticket.asked" && e.step === gate.step && e.payload.visit === gate.visit);
      if (polled && !posted) return at("planning", PLAN, gate.step, gate.openedAt);
      const summary = plan?.summary ?? gate.question;
      return { ...at("plan", YOU, gate.step, posted?.at ?? gate.openedAt, short(summary)),
        plan: { id: where.plan?.id ?? planId(run, gate), summary, steps: strings(plan?.steps), files: strings(plan?.files), risks: strings(plan?.risks) } };
    }
    if (gate.step === "clarify") return at("question", YOU, gate.step, gate.openedAt, short(plan?.question ?? gate.question));
    return at("protected", YOU, gate.step, gate.openedAt, short(gate.question));
  }
  if (hold?.parked) {
    const step = hold.step ?? where.current?.step ?? where.last?.step ?? "";
    return at("paused", stationOf(step), step, hold.since, firstLine(hold.reason), hold.resumeAt);
  }
  // Held for tickets that are all done now: it starts when the scheduler next looks.
  if (hold?.cause === "links") return at("line", LINE, null, hold.since);
  if (hold) return { ...at("held", LINE, null, hold.since, hold.reason), heldBy: hold.cause };
  // Answered, and not yet taken up again: the engine still calls the run waiting.
  if (run.state === "waiting" && answered) {
    const approved = answered.step === "approve" && answered.choice === "approve";
    const next = approved ? BUILD : answered.step === "protect" ? CHECK : answered.step === "protectCheck" ? REVIEW : PLAN;
    return at(approved ? "approved" : "line", next, null, answered.at);
  }
  if (run.state === "queued") {
    const retried = events.findLast((e) => e.type === "run.retried");
    return at("line", LINE, null, retried?.at ?? run.createdAt);
  }
  const { current, last } = where;
  const step = current ?? last;
  // Before its first step a run is provisioning; between two it is at the one it finished.
  const station = step ? stationOf(step.step) : isRevision(run) ? BUILD : PLAN;
  const since = current?.startedAt ?? last?.at ?? events.findLast((e) => e.type === "run.started" || e.type === "run.resumed")?.at ?? run.createdAt;
  return at(station === YOU || station === LINE ? "planning" : WORKING[station]!, station === YOU ? PLAN : station, step?.step ?? null, since);
}

/** A run that stopped short, at the step it got to. */
const stop = (run: RunRow, steps: StepRow[], events: Event[]): Position => {
  const last = steps.toSorted((a, b) => a.startedAt - b.startedAt).at(-1);
  return { state: "stop", station: last ? stationOf(last.step) : LINE, step: last?.step ?? null, since: run.finishedAt!, resumeAt: null, text: firstLine(run.reason),
    diagnosis: diagnose(events) };
};

/** A delivered change request with no revision under way: what a person has to do about it. */
async function delivered(base: RunRow, events: Event[], revisions: RunRow[], stepsOf: (runId: string) => StepRow[],
  eventsOf: (runId: string) => Promise<Event[]>): Promise<Position & { runId: string }> {
  const observed = events.findLast((e) => e.type === "change.observed");
  const done = revisions.filter((r) => r.state === "delivered");
  const newest = revisions.filter((r) => runKind(r.workflow) === "revision").at(-1);
  if (newest && stopped(newest) && !done.some((r) => r.createdAt > newest.createdAt) && !(observed && observed.at > newest.finishedAt!)) {
    return { ...stop(newest, stepsOf(newest.runId), await eventsOf(newest.runId)), runId: newest.runId };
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
  const links = openLinks(await store.events(LINKS_RUN));
  const tickets: Omit<NowTicket, "after" | "holds">[] = [];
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
      // Decided from the links, not the run's reason: a link may have been added or done since it was held.
      const blocked = !isRevision(base) && !events.some((e) => e.type === "run.started") && waitsFor(links, base.project, base.ticket).length > 0;
      position = { ...live(base, events, standing(events), source !== null, blocked), runId: base.runId };
    } else if (!source) {
      // Nothing follows this ticket, so nothing would ever take it off the page once its run has ended.
      continue;
    } else if (stopped(base)) {
      const end = events.findLastIndex((e) => e.type === "run.finished");
      if (events.slice(end).some((e) => e.type === "ticket.closed")) continue;
      position = { ...stop(base, stepsOf(base.runId), events), runId: base.runId };
    } else if (underWay) {
      const its = await store.events(underWay.runId);
      const where = standing(its);
      position = { ...live(underWay, its, where, source !== null, false), runId: underWay.runId };
      if (where.revision && !where.revision.catchUp) revision = where.revision.round;
    } else position = await delivered(base, events, revisions, stepsOf, (runId) => store.events(runId));

    const issueUrl = issueLink(source, gitlabUrl);
    tickets.push({
      project: base.project, ticket: base.ticket, title: manifest.ticket.title, ...position, revision,
      startedAt: base.createdAt, forge: source?.forge ?? null, issueUrl, change: changeOf(events),
    });
  }

  return {
    tickets: chains(tickets, links).sort((a, b) => a.since - b.since),
    usual: STATIONS.map((_, station) => median(finished.flatMap((f) => f.times[station] ?? []))),
    lastMerged,
  };
}
