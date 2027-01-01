// Takes labelled tickets from a tracker into runs, and tells the tracker how
// each run ended. Every tick reconciles the runs under way first, then reports
// ended ones, then starts new ones. What has been told is in the journal, so a
// restarted process neither starts nor tells anything twice.
import { resolve } from "node:path";
import {
  allowLine, answerWaiting, listedProtected, PLAN_STEP, plannedFiles,
  BACKOFF_FROM, backoff, bothNames, byEitherName, git, hasEitherName, otherTicketPrefix, projectTicketNumber, pagesOf, type BrowserOutput, type Json, diagnose, diagnosisLines, hashOf, history, loadDefinitions, redact, unpath, repoPath, type ChangeRequest, type Engine, type Event, type Forge, type GateRow, type OpenGate, planId, standing as runStanding,
  LINKS_RUN, openLinks, ticketMatches, waitsFor, type Link,
  type Loaded, type PollHealth, type Project, type ReviewForge, type RuleResult, type RunRow, type Scheduler, type SiteVerdict, type Ticket, type TicketComment, type TicketSource, takesRevisions, workflowOf,
} from "@conveyor/kernel";
import { meansCommand, parseCommand, readCommands, readTrusted, type Given } from "./commands.ts";
import { branchName, captureText, isOwnEmail, madeUpData, madeUpText } from "./deliver.ts";
import { postPictures, NO_PICTURES, type Posted } from "./pictures.ts";
import { postSiteEvidence, siteRun } from "./site-evidence.ts";
import { workflowFiles, workflowRefusal } from "./workflow-files.ts";
import { sameTicket } from "./ticket-id.ts";
import { GitLabTickets } from "./gitlab.ts";
import { repoRefusalText, routeTicket } from "./repo-line.ts";
import { CATCH_UP, changeDiff, isRevision, MAX_REVISIONS, mergeConflicts, reviseBody } from "./revise.ts";

export interface Tracker {
  source: TicketSource;
  forge: Forge & ReviewForge;
  /** The label that asks for a run. */
  label: string;
}

export const LABELS = { running: "conveyor:running", review: "conveyor:review", needsPerson: "conveyor:needs-person", approval: "conveyor:approval" };
export const INTAKE_LABEL = "conveyor:ready";
/** The label an approver adds to a ticket so that its plan goes on without waiting; a project may name another. */
export const NO_PLAN_REVIEW_LABEL = "conveyor:no-plan-review";

/** What was decided about the label for one visit of the plan's gate, as the journal holds it. */
export interface FastDecision { outcome: "given" | "kept"; reason?: string; by?: string; label: string }

/** The plan's gate (kept in the kernel's answer.ts), and the two gates that ask about a protected file the plan did not list. */
export { allowLine, PLAN_STEP };
export const PROTECT_STEPS: readonly string[] = ["protect", "protectCheck"];

/** The protected files the newest plan lists, found by code with the rules' own matcher: never a model. */
export const plannedProtected = (project: Project, events: Event[]): string[] => listedProtected(project.rules, events);

/** How long a repository the token was not given waits before it is asked about again. */
export const RECHECK_MS = 60_000;

/** The approvers, mentioned once at the foot of a comment that waits for them or tells them an end. */
export const mention = (project: Project): string => (project.approvers?.length ? `\n\ncc ${project.approvers.map((a) => `@${a}`).join(" ")}` : "");

export interface IntakeOptions {
  engine: Engine;
  scheduler: Scheduler;
  /** The git repository holding factory/. */
  root: string;
  /** The project's tracker, or null when it names none that is watched. */
  tracker: (project: Project) => Tracker | null;
  /** Which run ticket ids came from a tracker. */
  owns: (ticketId: string, project: Project) => boolean;
  intervalMs?: number;
  /** How long a repository the token was not given waits before it is asked about again; RECHECK_MS when not set. */
  recheckMs?: number;
  /** Called after each project's poll, and at the end of every tick, with every watched project's health so far. */
  onHealth?: (health: PollHealth[]) => void;
  /** The definitions to poll with; `loadDefinitions(root)` when not given. A service gives its folder's last good version. */
  definitions?: () => Promise<Loaded>;
  warn?: (message: string) => void;
}

/** A waiting plan that may be approved from the web page: the id of the plan, and the protected files approving it allows. */
export interface PageOffer { plan: string; allows: string[] }

/** Why an approval from the web page was not applied: 403 for who asked, 409 for how the run stands. */
export interface PageRefusal { refused: 403 | 409; reason: string }

/** A revision that started from these two commits. */
const sameCommits = (revise: NonNullable<Ticket["revise"]>, at: Standing): boolean => revise.head === at.head && revise.merge === at.base;

/** A run that ended short of delivering, and was not cancelled. */
const stoppedShort = (run: RunRow): boolean => run.state === "needs_person" || run.state === "failed";

/** Whether the run's latest end has been told to its ticket. */
const told = (events: { type: string }[]): boolean => {
  const end = events.findLastIndex((e) => e.type === "run.finished");
  return end >= 0 && events.slice(end).some((e) => e.type === "ticket.reported");
};

/** The labels of `list`, under either product name, that the ticket carries: what there is to take off it. */
const carried = (labels: readonly string[], list: readonly string[]): string[] => [...new Set(list.flatMap(bothNames))].filter((l) => labels.includes(l));

/** What a scoped label is one of: `stage` for `stage::review`. Null for a label without a scope. */
const scopeOf = (label: string): string | null => (label.includes("::") ? label.slice(0, label.lastIndexOf("::")) : null);

/**
 * The scoped labels this project's settings have Conveyor add at another moment, in the scope of one added now. They
 * are named for removal because not every GitLab server replaces them by itself, and GitHub never does. A label of
 * the same scope that the settings do not add is a person's, and stays.
 */
const replacedBy = (project: Project, add: string[]): string[] => {
  const scopes = new Set(add.map(scopeOf).filter((s) => s !== null));
  return Object.values(project.tracking?.labels ?? {}).flatMap((change) => change?.add ?? []).filter((l) => !add.includes(l) && scopes.has(scopeOf(l)!));
};

/** Ticket ids as a sentence lists them: "A", "A and B", "A, B and C". */
const listed = (ids: string[]): string => (ids.length > 1 ? `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}` : ids[0] ?? "");

/** The branch a run delivered to, or undefined when it delivered none. */
const deliveredBranch = (events: Event[]): string | undefined =>
  (events.findLast((e) => e.type === "step.finished" && e.payload.kind === "deliver" && e.payload.status === "succeeded")?.payload.output as { branch?: string } | undefined)?.branch;

/** The tickets a run was cancelled for because a link was added after it started, or undefined when it was not. */
const relinked = (events: Event[]): string[] | undefined => {
  const relink = events.findLast((e) => e.type === "run.cancel_requested")?.payload?.relink;
  return Array.isArray(relink) && relink.length ? relink.map(String) : undefined;
};

/** The scoped labels that say a run is under way: they go when it is cancelled or its ticket is closed. */
const startStages = (project: Project): string[] => (project.tracking?.labels?.start?.add ?? []).filter((l) => scopeOf(l) !== null);

/** How a change request stands against its target branch's newest commit, as the copy of the repository has them. */
interface Standing { head: string; base: string; behind: boolean; conflicts: boolean }

/** The revisions a change request has had, catch-ups included. */
interface Revisions {
  /** Those that count towards the most it gets: not the cancelled ones, nor those that only caught up with the target branch. */
  used: number;
  active: boolean;
  runs: { run: RunRow; revise: NonNullable<Ticket["revise"]> }[];
}

export class Intake {
  #options: IntakeOptions;
  /** The definitions of the last poll. */
  #loaded: Awaited<ReturnType<typeof loadDefinitions>> | undefined;
  #warn: (message: string) => void;
  #timer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> = Promise.resolve();
  #stopped = false;
  /** Tracker ids of approvers' logins, asked again each tick so that a renamed or removed login is noticed. */
  #ids = new Map<string, string>();
  #health = new Map<string, PollHealth>();
  /** Whether the token was given each project's repository, asked once in this process's life. */
  #reached = new Map<string, boolean>();
  /** When a repository the token was not given was last asked about, so that one added later is found without a restart. */
  #askedAt = new Map<string, number>();
  /** Errors on single tickets in the poll under way, by project. */
  #ticketErrors = new Map<string, Map<string, string>>();

  /** Each project's last poll, last error and next due time. */
  health(): PollHealth[] {
    return [...this.#health.values()];
  }

  constructor(options: IntakeOptions) {
    this.#options = options;
    this.#warn = options.warn ?? (() => {});
  }

  /** Ticks now, and again `intervalMs` after each tick ends. */
  start(): void {
    const again = () => {
      this.#ticking = this.tick().catch((error) => this.#warn(`the poll failed: ${(error as Error).message}`)).then(() => {
        if (!this.#stopped) this.#timer = setTimeout(again, this.#options.intervalMs ?? 30_000);
      });
    };
    again();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await this.#ticking;
  }

  #definitions(): Promise<Loaded> {
    return this.#options.definitions?.() ?? loadDefinitions(this.#options.root);
  }

  async tick(): Promise<void> {
    const loaded = await this.#definitions();
    this.#loaded = loaded;
    this.#ids = new Map();
    const interval = this.#options.intervalMs ?? 30_000;
    // A project removed from the definitions, or no longer watched, is not polled and drops out of health.
    for (const id of this.#health.keys()) {
      const project = Object.hasOwn(loaded.definitions.projects, id) ? loaded.definitions.projects[id] : undefined;
      if (project && this.#options.tracker(project)) continue;
      this.#health.delete(id);
      for (const map of [this.#reached, this.#askedAt]) for (const key of map.keys()) if (key.startsWith(`${id} `)) map.delete(key);
    }
    try {
      await this.#poll(loaded, interval);
    } finally {
      this.#options.onHealth?.(this.health());
    }
  }

  async #poll(loaded: Loaded, interval: number): Promise<void> {
    for (const project of Object.values(loaded.definitions.projects)) {
      const tracker = this.#options.tracker(project);
      if (!tracker) continue;
      const health = this.#health.get(project.id) ?? { project: project.id, lastPollAt: null, lastOkAt: null, lastError: null, failures: 0, nextPollAt: null };
      this.#health.set(project.id, health);
      if (project.paused === true) {
        Object.assign(health, { paused: true, lastError: null, failures: 0, nextPollAt: null, tickets: [] });
        this.#options.onHealth?.(this.health());
        continue;
      }
      delete health.paused;
      // One token serves every project of its tracker, and may not have been given them all.
      const where = `${project.id} ${JSON.stringify(project.tracker)}`;
      if (this.#reached.get(where) === false) {
        // An installation or a token may have been given the repository since: ask again once a minute.
        if (Date.now() - (this.#askedAt.get(where) ?? 0) < (this.#options.recheckMs ?? RECHECK_MS)) continue;
        this.#reached.delete(where);
      }
      // A project that keeps failing is asked less often, and the failure stays in view.
      if (health.failures >= BACKOFF_FROM && health.nextPollAt !== null && Date.now() < health.nextPollAt) continue;
      health.lastPollAt = Date.now();
      this.#ticketErrors.set(project.id, new Map());
      try {
        if (!this.#reached.has(where)) {
          this.#askedAt.set(where, Date.now());
          const reached = (await tracker.source.reachable?.()) ?? true;
          this.#reached.set(where, reached);
          if (!reached) {
            health.lastPollAt = null;
            health.lastError = "not polled: the token was not given this repository; give it access (or install the app on it) and it is polled again within a minute";
            health.failures = 0;
            health.nextPollAt = null;
            this.#warn(`project "${project.id}": ${health.lastError}`);
            this.#options.onHealth?.(this.health());
            continue;
          }
          await this.#label(project, tracker);
        }
        await this.#project(project, tracker, loaded);
        health.lastOkAt = Date.now();
        health.lastError = null;
        health.failures = 0;
      } catch (error) {
        health.lastError = (error as Error).message;
        health.failures++;
        this.#warn(`project "${project.id}": ${health.lastError} (failed ${health.failures} in a row; next try in ${Math.round(backoff(health.failures, interval) / 1000)}s)`);
      }
      health.tickets = [...(this.#ticketErrors.get(project.id) ?? [])].map(([ticket, error]) => ({ ticket, error }));
      // A healthy project is polled at every tick; only a failing one waits.
      health.nextPollAt = health.failures ? Date.now() + backoff(health.failures, interval) : null;
      this.#options.onHealth?.(this.health());
    }
  }

  /** The plan of this run that this person may approve from the web page now, or null. `identity` is their Tailscale login. */
  async pageOffer(runId: string, identity: string): Promise<PageOffer | null> {
    // Asked every second by an open page: the definitions of the last poll are new enough to draw a button from.
    const found = await this.#pageGate(runId, identity, this.#loaded ?? await this.#definitions());
    return "refused" in found ? null : { plan: planId(found.run, found.gate), allows: found.allows };
  }

  /**
   * Approves a waiting plan for a person who asked from the web page. The caller has established who they are; this
   * decides whether they may, against the definitions as committed now, and allows what a thumbs-up on the ticket
   * would. The journal records who, and that it came from the page. Null when it was applied.
   */
  async approveFromPage(runId: string, plan: string, identity: string): Promise<PageRefusal | null> {
    const { engine, scheduler } = this.#options;
    const found = await this.#pageGate(runId, identity, await this.#definitions());
    if ("refused" in found) return found;
    const { run, gate, tracker, approver, project } = found;
    const stale = (reason: string): PageRefusal => ({ refused: 409, reason });
    if (plan !== planId(run, gate)) return stale("That plan is no longer the one waiting; reload the page.");
    // The ticket may have been closed, or taken back from Conveyor, since the last poll.
    const ticket = await tracker.source.get(run.ticket);
    if (!ticket?.open || ![tracker.label, LABELS.running, LABELS.approval].some((l) => hasEitherName(ticket.ticket.labels, l))) {
      return stale("The ticket is closed or no longer Conveyor's.");
    }
    // A fault while the plan still waits is thrown; only an answer that came first makes this one stale.
    const result = await answerWaiting(engine, { runId, step: gate.step, visit: gate.visit, choice: "approve", words: "", project });
    if (result.outcome === "taken") return stale(result.error.message);
    const { allowed } = result;
    await engine.store.append(runId, {
      type: "ticket.command",
      payload: { comment: `page:${gate.step}:${gate.visit}`, command: "approve", outcome: "applied", via: "page", by: approver, identity, ...(allowed.length && { allowed }) },
    });
    scheduler.submit(runId);
    return null;
  }

  /** The waiting plan of a run and who this person is to its project, or why they may not approve it here. */
  async #pageGate(runId: string, identity: string, loaded: Awaited<ReturnType<typeof loadDefinitions>>) {
    const { engine, owns } = this.#options;
    const no = (refused: 403 | 409, reason: string): PageRefusal => ({ refused, reason });
    const run = (await engine.store.runs()).find((r) => r.runId === runId);
    if (!run) return no(409, "There is no such run.");
    const project = byEitherName(loaded.definitions.projects, run.project);
    const named = Object.entries(project?.pageApprovers ?? {}).find(([login]) => login.toLowerCase() === identity.toLowerCase())?.[1];
    const approver = project?.approvers?.find((a) => a.toLowerCase() === named?.toLowerCase());
    if (!project || !approver) return no(403, `${identity} is not an approver of this project.`);
    const tracker = owns(run.ticket, project) && !project.paused ? this.#options.tracker(project) : null;
    if (!tracker) return no(409, "Conveyor is not watching this ticket.");
    const gate = runStanding(await engine.store.events(runId)).gate;
    if (!gate || gate.step !== PLAN_STEP || run.finishedAt !== null || gate.expired) return no(409, "No plan of this run waits for approval.");
    const events = await engine.store.events(runId);
    // Once the plan is on the ticket it has passed the checks that can end a run before anyone answers.
    if (!events.some((e) => e.type === "ticket.asked" && e.step === gate.step && e.payload.visit === gate.visit)) return no(409, "The plan is not on its ticket yet.");
    const allows = plannedProtected(project, events);
    if (allows.length && project.protectedOk === "typed") return no(409, "This plan lists protected files, so its allow line must be typed on the ticket.");
    return { run, gate, tracker, approver, allows, project };
  }

  /** An error on one ticket: warned, and kept in the project's health until its next poll. */
  #ticketFailed(project: Project, ticket: string, message: string): void {
    this.#warn(`project "${project.id}", ${ticket}: ${message}`);
    const errors = this.#ticketErrors.get(project.id) ?? new Map<string, string>();
    this.#ticketErrors.set(project.id, errors);
    if (!errors.has(ticket)) errors.set(ticket, message);
  }

  /** A repository new to Conveyor has no label to ask for a run with. The others come with their first use. */
  async #label(project: Project, tracker: Tracker): Promise<void> {
    try {
      await tracker.source.ensureLabel?.(tracker.label);
    } catch (error) {
      this.#warn(`project "${project.id}": the label ${tracker.label} could not be made, so make it by hand: ${(error as Error).message}`);
    }
  }

  async #project(project: Project, tracker: Tracker, loaded: Awaited<ReturnType<typeof loadDefinitions>>): Promise<void> {
    const { engine, owns } = this.#options;
    const ids = bothNames(project.id);
    const runs = async () => (await engine.store.runs()).filter((r) => ids.includes(r.project) && owns(r.ticket, project));
    const each = async (list: Iterable<string | RunRow>, work: (item: any) => Promise<void>) => {
      for (const item of list) {
        try {
          await work(item);
        } catch (error) {
          this.#ticketFailed(project, typeof item === "string" ? item : item.ticket, (error as Error).message);
        }
      }
    };
    await each((await runs()).filter((r) => r.finishedAt === null), (run: RunRow) => this.#commands(run, project, tracker));
    await each((await runs()).filter((r) => r.finishedAt === null), (run: RunRow) => this.#reconcile(run, project, tracker));
    await each((await runs()).filter((r) => r.finishedAt !== null), (run: RunRow) => this.#report(run, project, tracker));
    // Delivered change requests that have no outcome yet: what people said, what failed, whether they were merged.
    const watched = (await runs()).filter((r) => r.state === "delivered" && !isRevision(r.workflow));
    const open = [];
    for (const run of watched) {
      if (!(await engine.store.events(run.runId)).some((e) => e.type === "change.outcome")) open.push(run);
    }
    if (open.length) {
      try {
        await tracker.forge.mirror(repoPath(this.#options.root, this.#options.engine.dataDir, project.repo));
      } catch (error) {
        this.#warn(`project "${project.id}": the copy of the repository was not brought up to date: ${(error as Error).message}`);
      }
    }
    await each(open, (run: RunRow) => this.#follow(run, project, tracker, loaded));
    await each((await runs()).filter((r) => r.state === "delivered" && !isRevision(r.workflow)), (run: RunRow) => this.#settle(run, project, tracker));
    await this.#release(project, tracker, loaded);
    const latest = new Map((await runs()).filter((r) => !isRevision(r.workflow)).sort((a, b) => a.createdAt - b.createdAt).map((r) => [r.ticket, r]));
    await each([...latest.values()].filter((r) => r.state === "needs_person" || r.state === "failed"), (run: RunRow) => this.#closed(run, project, tracker));
    const ready: string[] = [];
    for (const label of bothNames(tracker.label)) ready.push(...await tracker.source.listReady(label));
    await each(new Set(ready), (id: string) => this.#take(id, project, tracker, loaded));
  }

  /**
   * Stops a run whose plan waits for approval and changes a file under .github/workflows that the forge would refuse:
   * nothing of it is built. The reason is in the journal before the run is cancelled, so a restart ends it the same way.
   */
  async #undeliverable(run: RunRow, tracker: Tracker): Promise<boolean> {
    const { engine } = this.#options;
    const gate = runStanding(await engine.store.events(run.runId)).gate;
    if (gate?.step !== PLAN_STEP) return false;
    const events = await engine.store.events(run.runId);
    if (!events.some((e) => e.type === "ticket.refused")) {
      const files = workflowFiles(plannedFiles(events));
      const why = files.length ? await tracker.forge.workflowsRefused?.() : null;
      if (!why) return false;
      await engine.store.append(run.runId, { type: "ticket.refused", payload: { files, why } });
    }
    await engine.cancel(run.runId);
    return true;
  }

  /** A run whose ticket was closed, or lost every label of Conveyor's, is cancelled. */
  async #reconcile(run: RunRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine, scheduler } = this.#options;
    const found = await tracker.source.get(run.ticket);
    const labels = found?.ticket.labels ?? [];
    // A revision runs on a ticket that has been delivered: it ends with the ticket, and its labels are left as they are.
    if (isRevision(run.workflow)) {
      if (!found?.open) await engine.cancel(run.runId);
      else scheduler.submit(run.runId);
      return;
    }
    // A run a person retried is live while its ticket still shows the end it had; the next label it gets replaces that.
    const retried = (await engine.store.events(run.runId)).some((e) => e.type === "run.retried");
    const live = [tracker.label, LABELS.running, LABELS.approval, ...(retried ? [LABELS.needsPerson] : [])];
    if (!found?.open || !live.some((l) => hasEitherName(labels, l))) {
      await engine.cancel(run.runId);
      return;
    }
    if (await this.#undeliverable(run, tracker)) return;
    await this.#waits(run.runId, run.ticket, project, tracker);
    await this.#tell(run, project, tracker);
    const openGate = async () => runStanding(await engine.store.events(run.runId)).gate;
    let gate = await openGate();
    // The gate may have opened since the label was looked at: it is decided before the plan's comment says what it waits for.
    if (gate) {
      await this.#fast(run, project, tracker, await this.#approvers(project, tracker));
      gate = await openGate();
    }
    if (gate) {
      await this.#ask(run, gate, project, tracker);
      await this.#markWaiting(run.ticket, labels, tracker);
    } else await this.#markRunning(run.ticket, labels, tracker);
    scheduler.submit(run.runId);
  }

  /** The branch a change of this project is made on and delivered to. */
  async #base(project: Project): Promise<string | undefined> {
    if (project.branch) return project.branch;
    return git(repoPath(this.#options.root, this.#options.engine.dataDir, project.repo), "symbolic-ref", "--short", "HEAD").then((s) => s.trim() || undefined, () => undefined);
  }

  /** Posts a plan that Conveyor went ahead with by itself on the ticket, once per gate: no person was asked. */
  async #tell(run: RunRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine } = this.#options;
    const events = await engine.store.events(run.runId);
    const auto = events.findLast((e) => e.type === "gate.answered" && e.step === PLAN_STEP && e.payload.via === "auto");
    if (!auto || events.some((e) => e.type === "ticket.told" && e.step === PLAN_STEP && e.payload.visit === auto.payload.visit)) return;
    const gate = (await engine.store.gates(run.runId)).find((g) => g.step === PLAN_STEP && g.visit === auto.payload.visit);
    if (!gate) return;
    // The comment's key is the gate's, so that a restart before the journal heard of it posts nothing twice.
    await tracker.source.comment(run.ticket, goingAheadText(run, gate, await this.#base(project)) + mention(project), `${run.runId}:${gate.step}:${gate.visit}`);
    await engine.store.append(run.runId, { type: "ticket.told", step: gate.step, payload: { visit: gate.visit } });
  }

  /** Posts a waiting gate's question on the ticket, once. */
  async #ask(run: RunRow, gate: GateRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine } = this.#options;
    const events = await engine.store.events(run.runId);
    if (events.some((e) => e.type === "ticket.asked" && e.step === gate.step && e.payload.visit === gate.visit)) return;
    const commands = !!project.approvers?.length && !!tracker.source.comments;
    // The comment's key is the gate's, so that a restart before the journal heard of it posts nothing twice.
    const files = gate.step === PLAN_STEP ? plannedProtected(project, events) : [];
    const fast = events.findLast((e) => e.type === "ticket.fast" && e.payload.visit === gate.visit)?.payload as unknown as FastDecision | undefined;
    await tracker.source.comment(run.ticket, askText(run, gate, commands, await this.#base(project), tracker.source.reactions ? project.approval : undefined, { files, typed: project.protectedOk === "typed" }, fast) + mention(project), `${run.runId}:${gate.step}:${gate.visit}`);
    await engine.store.append(run.runId, { type: "ticket.asked", step: gate.step, payload: { visit: gate.visit } });
  }

  async #approvers(project: Project, tracker: Tracker): Promise<Set<string>> {
    const ids = new Set<string>();
    if (!project.approvers?.length || !tracker.source.userId || !tracker.source.comments) return ids;
    for (const login of project.approvers) {
      const key = login.toLowerCase();
      let id = this.#ids.get(key) ?? null;
      if (id === null) {
        id = await tracker.source.userId(login);
        if (id === null) {
          this.#warn(`project "${project.id}": approver "${login}" is not a user of its tracker`);
          continue;
        }
        this.#ids.set(key, id);
      }
      ids.add(id);
    }
    return ids;
  }

  /**
   * The label that lets a plan go on without waiting. Decided once for the plan's gate, from what the tracker says
   * about who added the label and when, and written to the journal before the plan's comment is posted, so a restart repeats nothing.
   * A decision made after that comment is told in a second one, posted before the journal hears of it.
   * It counts only when an approver, by the tracker's id, added it before the plan was ready, and never for a plan that
   * follows a question, lists a protected file, or follows a rejection: those ask as usual.
   */
  async #fast(run: RunRow, project: Project, tracker: Tracker, approvers: Set<string>): Promise<void> {
    const { engine, scheduler } = this.#options;
    const gate = runStanding(await engine.store.events(run.runId)).gate;
    if (!gate || gate.step !== PLAN_STEP || gate.expired) return;
    const events = await engine.store.events(run.runId);
    const label = project.noPlanReviewLabel ?? NO_PLAN_REVIEW_LABEL;
    const decided = events.find((e) => e.type === "ticket.fast" && e.payload.visit === gate.visit);
    let decision = decided?.payload as unknown as (FastDecision & { userId?: string; at?: number }) | undefined;
    if (!decision) {
      if (!tracker.source.labeledBy) return;
      const found = await tracker.source.get(run.ticket);
      const on = bothNames(label).find((l) => found?.ticket.labels.includes(l));
      if (!on) return;
      const by = await tracker.source.labeledBy(run.ticket, on);
      const asked = (await engine.store.gates(run.runId)).some((g) => g.step === "clarify");
      const unlisted = plannedProtected(project, events);
      const reason =
        !approvers.size ? "this project names no approvers, so the label has no effect"
        : !by ? "the tracker does not say who added it, so it has no effect"
        : !approvers.has(by.userId) ? "it was added by someone who is not an approver, so it has no effect"
        : by.createdAt + 1000 > gate.openedAt ? "it was added after the plan was ready, so it has no effect on this plan"
        : gate.visit > 1 ? "this plan follows a rejection, which always asks"
        : asked ? "the planner asked a question on this ticket, so its plan asks as usual"
        : unlisted.length ? `this plan lists protected files (${unlisted.join(", ")}), which always ask`
        : undefined;
      const login = by ? [...this.#ids].find(([, id]) => id === by.userId)?.[0] : undefined;
      decision = { outcome: reason ? "kept" : "given", label: on, ...(reason && { reason }), ...(login && { by: login }), ...(by && { userId: by.userId, at: by.createdAt }) };
      if (events.some((e) => e.type === "ticket.asked" && e.step === gate.step && e.payload.visit === gate.visit)) {
        // Posted first, so that a failed post is tried again; the key keeps it to one.
        await tracker.source.comment(run.ticket, lateText(run, gate, decision), `${run.runId}:${gate.step}:${gate.visit}:label`);
      }
      await engine.store.append(run.runId, { type: "ticket.fast", step: gate.step, payload: { visit: gate.visit, ...decision } as never });
    }
    if (decision.outcome !== "given") return;
    // Conveyor's own comment for the plan first, so that the ticket shows the plan and how to stop the run.
    await this.#ask(run, gate, project, tracker);
    const comment = `label:${label}:${decision.userId}:${decision.at}`;
    // It never answers a plan that lists a protected file, so nothing is allowed here.
    const result = await answerWaiting(engine, { runId: run.runId, step: gate.step, visit: gate.visit, choice: "approve", words: "", project });
    if (result.outcome === "taken") return;
    await engine.store.append(run.runId, {
      type: "ticket.command",
      payload: { comment, author: decision.userId ?? null, command: "approve", outcome: "applied", via: "label", label },
    });
    scheduler.submit(run.runId);
  }

  /**
   * Applies what approvers wrote on the ticket: /convey approve, reject, answer and cancel. Each comment is used
   * once, the journal holding which, so a restart or a second process applies nothing twice. A comment that was
   * likely meant as an answer, and is none, gets a reply that says how to answer.
   */
  async #commands(run: RunRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine, scheduler } = this.#options;
    // Before any answer is read: a thumbs-up does not let such a plan be built.
    if (await this.#undeliverable(run, tracker)) return;
    const approvers = await this.#approvers(project, tracker);
    await this.#fast(run, project, tracker, approvers);
    if (!approvers.size) return;
    const events = await engine.store.events(run.runId);
    const used = new Set(events.filter((e) => e.type === "ticket.command").map((e) => String(e.payload.comment)));
    const comments = await tracker.source.comments!(run.ticket);
    let gate: OpenGate | null | undefined = runStanding(await engine.store.events(run.runId)).gate;
    const form = project.approval ?? "command";
    const given = readCommands(comments, {
      approvers, from: run.createdAt, used,
      ...(form === "plain-words" && gate?.choices.includes("approve") && { plainApproval: planId(run, gate) }),
    });
    const note = (g: Given, outcome: "applied" | "ignored", reason?: string, allowed: string[] = []) =>
      engine.store.append(run.runId, {
        type: "ticket.command",
        payload: { comment: g.comment.id, author: g.comment.authorId, command: g.command.name, outcome, ...(reason && { reason }), ...(allowed.length && { allowed }) },
      });
    for (const one of given) {
      const { command, comment } = one;
      if (command.name === "cancel") {
        await engine.cancel(run.runId);
        await note(one, "applied");
        return;
      }
      // Only what was written while the gate was open, and before it ran out, answers it.
      if (!gate || comment.createdAt < Math.floor(gate.openedAt / 1000) * 1000 || comment.createdAt > gate.expiresAt || gate.expired) continue;
      if (command.name === "approve" && command.plan !== planId(run, gate)) {
        await this.#help(run, gate, comment, "That approval names another plan.", tracker, project);
        await note(one, "ignored", "it names another plan");
        continue;
      }
      if (!gate.choices.includes(command.name)) {
        await this.#help(run, gate, comment, `\`/convey ${command.name}\` does not answer this.`, tracker, project);
        await note(one, "ignored", `the gate takes: ${gate.choices.join(", ")}`);
        continue;
      }
      // An approval's other lines go with it: an `allow: path` line there is what allows a protected path.
      const words = command.name === "reject" ? command.reason : command.name === "answer" ? command.text : command.name === "approve" ? command.note ?? "" : "";
      // Thrown while still open: the run was busy, and the comment is read again next time.
      const result = await answerWaiting(engine, { runId: run.runId, step: gate.step, visit: gate.visit, choice: command.name, words, project });
      if (result.outcome === "taken") {
        await note(one, "ignored", "another answer came first");
        gate = undefined;
        continue;
      }
      await note(one, "applied", undefined, result.allowed);
      gate = undefined;
      scheduler.submit(run.runId);
    }
    if (gate && form !== "command" && gate.choices.includes("approve") && tracker.source.reactions) {
      if (await this.#thumbsUp(run, gate, approvers, used, tracker, project, events)) return;
    }
    if (!gate || gate.expired) return;
    // Only once the question is on the ticket: before that, nobody was answering it.
    const at = ({ type, step, payload }: Event, of: string) => type === of && step === gate!.step && payload.visit === gate!.visit;
    const asked = events.find((e) => at(e, "ticket.asked"));
    if (!asked) return;
    const helped = events.filter((e) => at(e, "ticket.helped"));
    const unread = readTrusted(comments, { approvers, from: asked.at, until: gate.expiresAt, used: new Set(helped.map((e) => String(e.payload.comment))) })
      .filter((c) => !parseCommand(c.body));
    // A command gone wrong is always told. People may also just talk: plain words are told once per question.
    const wrong = unread.findLast((c) => meansCommand(c.body));
    const plain = helped.some((e) => e.payload.plain) ? undefined : unread.at(-1);
    if (wrong) {
      // One reply serves all that is unread.
      for (const c of unread) if (c !== wrong) await this.#helped(run, gate, c);
      await this.#help(run, gate, wrong, "Conveyor could not read that command.", tracker, project);
    } else if (plain) await this.#help(run, gate, plain, "Conveyor acts on commands only, so that comment changed nothing.", tracker, project);
  }

  /**
   * A thumbs-up on Conveyor's own comment for this gate approves its plan, when an approver, by the tracker's id,
   * gave it while the gate was open and the comment was never edited. The comment is the gate's own, so a
   * reaction on an older plan's comment is never read. Whether it answered.
   */
  async #thumbsUp(run: RunRow, gate: OpenGate, approvers: Set<string>, used: Set<string>, tracker: Tracker, project: Project, events: Event[]): Promise<boolean> {
    const { engine, scheduler } = this.#options;
    if (gate.expired) return false;
    const found = await tracker.source.reactions!(run.ticket, `${run.runId}:${gate.step}:${gate.visit}`);
    if (!found || found.edited) return false;
    const from = Math.floor(gate.openedAt / 1000) * 1000;
    const one = found.thumbsUp
      .filter((r) => approvers.has(r.userId) && r.createdAt >= from && r.createdAt <= gate.expiresAt && !used.has(`reaction:${found.commentId}:${r.userId}`))
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!one) return false;
    const files = gate.step === PLAN_STEP ? plannedProtected(project, events) : [];
    const typed = project.protectedOk === "typed";
    const note = (outcome: "applied" | "ignored", reason?: string, allowed: string[] = []) => engine.store.append(run.runId, {
      type: "ticket.command",
      payload: { comment: `reaction:${found.commentId}:${one.userId}`, author: one.userId, command: "approve", outcome, via: "thumbs-up", ...(reason && { reason }), ...(allowed.length && { allowed }) },
    });
    if (typed && files.length) {
      // The files are allowed by a typed line only: the thumbs-up starts nothing, and is told once.
      await tracker.source.comment(run.ticket, [
        `A thumbs-up does not approve this plan: it lists protected files (${files.join(", ")}) and this project asks for the allow line to be typed.`, "",
        "Write a new comment with both lines:", "", "```", `/convey approve ${planId(run, gate)}`, allowLine(files), "```", "",
        "<details><summary>For agents</summary>", "", `Run: ${run.runId}`, `Step: ${gate.step} (visit ${gate.visit})`, "", "</details>", "",
      ].join("\n"), `${run.runId}:${gate.step}:${gate.visit}:allow-needed`);
      await note("ignored", "the allow line is needed");
      return true;
    }
    const result = await answerWaiting(engine, { runId: run.runId, step: gate.step, visit: gate.visit, choice: "approve", words: "", project });
    if (result.outcome === "taken") {
      await note("ignored", "another answer came first");
      return true;
    }
    await note("applied", undefined, result.allowed);
    scheduler.submit(run.runId);
    return true;
  }

  /** Answers a comment that changed nothing with how to answer the question, once per comment. */
  async #help(run: RunRow, gate: GateRow, comment: TicketComment, why: string, tracker: Tracker, project: Project): Promise<void> {
    await tracker.source.comment(run.ticket, helpText(run, gate, why, tracker.source.reactions ? project.approval : undefined), `${run.runId}:${gate.step}:${gate.visit}:help:${comment.id}`);
    await this.#helped(run, gate, comment);
  }

  async #helped(run: RunRow, gate: GateRow, comment: TicketComment): Promise<void> {
    await this.#options.engine.store.append(run.runId, {
      type: "ticket.helped", step: gate.step, payload: { visit: gate.visit, comment: comment.id, plain: !meansCommand(comment.body) },
    });
  }

  /** Applies a project's own label change for a moment of the run. */
  async #moment(id: string, moment: "start" | "review", labels: string[], project: Project, tracker: Tracker): Promise<void> {
    const change = project.tracking?.labels?.[moment];
    // A label the ticket already carries under the other name is not added a second time.
    const add = (change?.add ?? []).filter((l) => labels.includes(l) || !hasEitherName(labels, l));
    const remove = carried(labels, [...(change?.remove ?? []), ...replacedBy(project, change?.add ?? [])])
      .filter((l) => !(change?.add ?? []).some((wanted) => bothNames(wanted).includes(l)));
    if (add.length || remove.length) await tracker.source.setLabels(id, { add, remove });
  }

  /**
   * What a merge or a close leaves on the ticket, once per run: conveyor:review goes, the project's merge labels are
   * set, and a merge closes the issue when the project says so. A run whose outcome was recorded before this was
   * done is settled the same way the first time it is seen, so a ticket left behind is repaired.
   */
  async #settle(run: RunRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine } = this.#options;
    const events = await engine.store.events(run.runId);
    const outcome = events.findLast((e) => e.type === "change.outcome");
    if (!outcome || events.some((e) => e.type === "ticket.settled")) return;
    const found = await tracker.source.get(run.ticket);
    if (found) {
      const merged = outcome.payload.state === "merged";
      const change = merged ? project.tracking?.labels?.merge : undefined;
      const wanted = change?.add ?? [];
      const add = wanted.filter((l) => !hasEitherName(found.ticket.labels, l));
      const remove = carried(found.ticket.labels, [LABELS.review, ...(change?.remove ?? []), ...replacedBy(project, wanted)])
        .filter((l) => !wanted.some((w) => bothNames(w).includes(l)));
      if (add.length || remove.length) await tracker.source.setLabels(run.ticket, { add, remove });
      if (merged && found.open && project.tracking?.closeOnMerge) await tracker.source.close?.(run.ticket);
    }
    await engine.store.append(run.runId, { type: "ticket.settled", payload: { state: outcome.payload.state } });
  }

  /**
   * A run that stopped keeps its stage, as a person may retry it. Once its ticket is closed that is recorded, so the
   * ticket is no longer in progress, and the stage goes, once per end of the run, so a person who puts it back is not overruled.
   */
  async #closed(run: RunRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine } = this.#options;
    const events = await engine.store.events(run.runId);
    if (!told(events) || events.slice(events.findLastIndex((e) => e.type === "run.finished")).some((e) => e.type === "ticket.closed")) return;
    const found = await tracker.source.get(run.ticket);
    if (found?.open) return;
    const remove = carried(found?.ticket.labels ?? [], startStages(project));
    if (remove.length) await tracker.source.setLabels(run.ticket, { add: [], remove });
    await engine.store.append(run.runId, { type: "ticket.closed", payload: { state: run.state } });
  }

  async #markWaiting(id: string, labels: string[], tracker: Tracker): Promise<void> {
    const add = [LABELS.approval].filter((l) => !hasEitherName(labels, l));
    const remove = carried(labels, [tracker.label, LABELS.running, LABELS.review, LABELS.needsPerson]);
    if (add.length || remove.length) await tracker.source.setLabels(id, { add, remove });
  }

  async #markRunning(id: string, labels: string[], tracker: Tracker): Promise<void> {
    const add = [LABELS.running].filter((l) => !hasEitherName(labels, l));
    const remove = carried(labels, [tracker.label, LABELS.review, LABELS.needsPerson, LABELS.approval]);
    if (add.length || remove.length) await tracker.source.setLabels(id, { add, remove });
  }

  /** Tells the ticket how its run ended, once. */
  async #report(run: RunRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine } = this.#options;
    const events = await engine.store.events(run.runId);
    if (told(events)) return;
    // A run that went ahead by itself and ended before a poll saw it tells its plan first.
    if (run.workflow !== CATCH_UP && !isRevision(run.workflow)) await this.#tell(run, project, tracker);
    // A run that was retried ends again, and is told again; its comment key then names which end.
    const ends = events.filter((e) => e.type === "run.finished");
    const key = ends.length > 1 ? `${run.runId}:${ends.at(-1)!.seq}` : run.runId;
    const found = await tracker.source.get(run.ticket);
    // A run cancelled because its ticket was linked after it started goes back to waiting, with nothing for a person to do.
    const relink = relinked(events);
    if (found && run.state === "cancelled" && relink) {
      // Links the planner added are told with their reasons and how to override them; any other keeps the plain words.
      const added = (await engine.store.events(LINKS_RUN)).filter((e) =>
        e.type === "link.added" && bothNames(project.id).includes(e.payload.blocked.project) && ticketMatches(run, e.payload.blocked.ticket));
      const links = relink.map((b) => added.findLast((e) => e.payload.blocker.ticket === b)?.payload);
      const planned = links.every((l) => l?.via === "planner");
      await tracker.source.comment(run.ticket, planned
        ? plannedRelinkText(run.ticket, links.map((l) => l!).map((l) => ({ ticket: String(l.blocker.ticket), why: typeof l.why === "string" ? l.why : undefined })))
        : `Cancelled because this ticket now waits for ${listed(relink)}. It goes back to waiting; nothing needs doing.`, key);
      await tracker.source.setLabels(run.ticket, {
        add: found.open && !hasEitherName(found.ticket.labels, tracker.label) ? [tracker.label] : [],
        remove: carried(found.ticket.labels, [LABELS.running, LABELS.approval, LABELS.review, LABELS.needsPerson, ...startStages(project)]),
      });
      await engine.store.append(run.runId, { type: "ticket.reported", payload: { state: run.state, relink } });
      return;
    }
    // A merge with no agent is unasked, so it is told only where it needs a person, which #follow does.
    if (found && run.workflow !== CATCH_UP) {
      if (isRevision(run.workflow)) {
        const browse = history(events).findLast((r) => r.step === "browse" || r.step === "rebrowse")?.output as BrowserOutput | undefined;
        // A picture that cannot be posted is left out; the comment about the revision is still made.
        const pictures = run.state !== "delivered" || !browse ? NO_PICTURES : await postPictures(
          browse, (artifact) => engine.artifacts.readBytes(run.runId, artifact), tracker.source.upload ? tracker.source : tracker.forge, `${run.ticket}-${run.runId}`,
          { heading: "Before and after, compared with the target branch" },
        ).catch((error: Error) => ({ ...NO_PICTURES, line: `Pictures were not posted: ${error.message.split("\n")[0]}` }));
        await tracker.source.comment(run.ticket, reviseText(run, events, pictures) + mention(project), key);
        // A revision leaves the change request's description as it is, so what it made up is said in a comment there too.
        const madeUp = run.state === "delivered" ? madeUpData(history(events).map((s) => s.output)) : [];
        const { branch } = (await engine.manifest(run.runId)).ticket;
        const change = madeUp.length && branch ? await tracker.forge.findChangeRequest(branch) : null;
        if (change) await tracker.forge.comment(change, [...madeUpText(madeUp), "<details><summary>For agents</summary>", "", `Run: ${run.runId}`, "", ...captureText(madeUp), "</details>", ""].join("\n"), `${key}:made-up`);
        await engine.store.append(run.runId, { type: "ticket.reported", payload: { state: run.state } });
        return;
      }
      // A security update's end carries its proof, pictures included; nothing here changes whether it passed.
      if (siteRun(events)) {
        await postSiteEvidence({
          source: tracker.source, upload: tracker.source.upload ? tracker.source : tracker.forge, ticket: run.ticket, run, events,
          read: (artifact) => engine.artifacts.readBytes(run.runId, artifact), key, noun: tracker.forge.noun ?? "pull request", mention: mention(project),
        });
      } else await tracker.source.comment(run.ticket, endText(run, events, tracker.forge.noun) + mention(project), key);
      const end = run.state === "delivered" ? LABELS.review : run.state === "cancelled" && !refusedPlan(events) ? null : LABELS.needsPerson;
      await tracker.source.setLabels(run.ticket, {
        add: end && !hasEitherName(found.ticket.labels, end) ? [end] : [],
        remove: carried(found.ticket.labels, [tracker.label, LABELS.running, LABELS.review, LABELS.needsPerson, LABELS.approval, ...(run.state === "cancelled" ? startStages(project) : [])])
          .filter((l) => !(end && bothNames(end).includes(l))),
      });
      if (run.state === "delivered") await this.#moment(run.ticket, "review", found.ticket.labels, project, tracker);
    }
    await engine.store.append(run.runId, { type: "ticket.reported", payload: { state: run.state } });
  }

  /** Every run of a ticket of this project, under either name of each. */
  async #runsOf(project: Project | string, ticket: string): Promise<RunRow[]> {
    const ids = bothNames(typeof project === "string" ? project : project.id);
    return (await this.#options.engine.store.runs()).filter((r) => ids.includes(r.project) && ticketMatches(r, ticket));
  }

  /**
   * Releases this project's tickets whose blockers were merged or closed, and cancels a run whose ticket was linked
   * after it started to a blocker still open. Every blocker is looked at before anything is cancelled, so a late link
   * to a blocker already done is released and leaves the run alone. A blocker that cannot be looked at stays blocking.
   */
  async #release(project: Project, tracker: Tracker, loaded: Awaited<ReturnType<typeof loadDefinitions>>): Promise<void> {
    const { engine, owns } = this.#options;
    const events = await engine.store.events(LINKS_RUN);
    const mine = openLinks(events).filter((l) => bothNames(project.id).includes(l.blocked.project) && owns(l.blocked.ticket, project));
    const open: Link[] = [];
    for (const link of mine) {
      try {
        const state = await this.#blockerState(link, loaded, project);
        if (state === "open") open.push(link);
        else if (state !== "unknown") await this.#linkDone(link, state, project, tracker);
      } catch (error) {
        this.#ticketFailed(project, link.blocked.ticket, (error as Error).message);
      }
    }
    const key = (l: Link) => JSON.stringify([l.blocked.project, l.blocked.ticket, l.blocker.project, l.blocker.ticket]);
    const addedAt = (link: Link) => events.findLast((e) => e.type === "link.added" && key(e.payload as unknown as Link) === key(link))?.at ?? 0;
    for (const ticket of new Set(open.map((l) => l.blocked.ticket))) {
      try {
        const links = open.filter((l) => l.blocked.ticket === ticket);
        for (const run of await this.#runsOf(project, ticket)) {
          if (run.finishedAt !== null || isRevision(run.workflow)) continue;
          const started = (await engine.store.events(run.runId)).find((e) => e.type === "run.started");
          if (!started) continue;
          // A link older than the run's start, as with a retried run, cancels nothing.
          const relink = links.filter((l) => addedAt(l) > started.at).map((l) => l.blocker.ticket);
          if (relink.length) await engine.cancel(run.runId, undefined, relink);
        }
      } catch (error) {
        this.#ticketFailed(project, ticket, (error as Error).message);
      }
    }
  }

  /** How a blocker stands: merged by Conveyor, closed, open, or unknown (no tracker has it), which is told in health. */
  async #blockerState(link: Link, loaded: Awaited<ReturnType<typeof loadDefinitions>>, project: Project): Promise<"merged" | "closed" | "open" | "unknown"> {
    const { engine } = this.#options;
    const { blocked, blocker } = link;
    const runs = (await this.#runsOf(blocker.project, blocker.ticket)).filter((r) => !isRevision(r.workflow));
    for (const run of runs) {
      if ((await engine.store.events(run.runId)).some((e) => e.type === "change.outcome" && e.payload.state === "merged")) return "merged";
    }
    const unknown = (why: string) => {
      this.#ticketFailed(project, blocked.ticket, `waits for ${blocker.ticket}, ${why}`);
      return "unknown" as const;
    };
    // A paused project's tracker is still asked about its tickets.
    const other = byEitherName(loaded.definitions.projects, blocker.project);
    const theirs = other ? this.#options.tracker(other) : null;
    if (!theirs) return unknown("which no tracker of Conveyor's watches");
    const found = await theirs.source.get(blocker.ticket);
    if (!found) return unknown("which its tracker no longer has");
    if (found.open) return "open";
    for (const run of runs.filter((r) => r.state === "delivered")) {
      const branch = deliveredBranch(await engine.store.events(run.runId));
      if (branch && (await theirs.forge.findChangeRequest(branch))?.state === "merged") return "merged";
    }
    return "closed";
  }

  /** The blocker is done: a close without a merge is told on the waiting ticket, the link is closed, and its runs are looked at again. */
  async #linkDone(link: Link, how: "merged" | "closed", project: Project, tracker: Tracker): Promise<void> {
    const { engine, scheduler } = this.#options;
    const { blocked, blocker } = link;
    if (how === "closed") {
      await tracker.source.comment(blocked.ticket, `No longer waiting for ${blocker.ticket}: it was closed without a Conveyor merge.${mention(project)}`, `links:${blocker.ticket}:closed`);
    }
    await engine.store.append(LINKS_RUN, { type: "link.done", payload: { blocked, blocker, how } });
    for (const run of await this.#runsOf(project, blocked.ticket)) if (run.finishedAt === null) scheduler.submit(run.runId);
  }

  /** Tells the ticket of a run that has not started which tickets it waits for, once for each set of them. */
  async #waits(runId: string, ticket: string, project: Project, tracker: Tracker): Promise<void> {
    const { engine } = this.#options;
    const list = waitsFor(openLinks(await engine.store.events(LINKS_RUN)), project.id, ticket).map((b) => b.ticket).sort();
    if (!list.length) return;
    const events = await engine.store.events(runId);
    if (events.some((e) => e.type === "run.started" || e.type === "run.finished")) return;
    const last = events.findLast((e) => e.type === "ticket.waits")?.payload.waitsFor as string[] | undefined;
    if (last?.join(",") === list.join(",")) return;
    await tracker.source.comment(ticket, `Waiting for ${listed(list)} before starting.`, `${runId}:waits:${hashOf(list.join(",")).slice(0, 16)}`);
    await engine.store.append(runId, { type: "ticket.waits", payload: { waitsFor: list } });
  }

  async #revisions(project: Project, ticket: string, branch: string): Promise<Revisions> {
    const { engine } = this.#options;
    const had: Revisions = { used: 0, active: false, runs: [] };
    for (const run of await engine.store.runs()) {
      if (!bothNames(project.id).includes(run.project) || run.ticket !== ticket || !isRevision(run.workflow)) continue;
      const ticketOf = (await engine.manifest(run.runId)).ticket;
      if (ticketOf.branch !== branch || !ticketOf.revise) continue;
      had.runs.push({ run, revise: ticketOf.revise });
      if (run.finishedAt === null) had.active = true;
      if (run.state !== "cancelled" && !ticketOf.revise.catchUp) had.used++;
    }
    return had;
  }

  async #standing(project: Project, change: ChangeRequest): Promise<Standing> {
    const mirror = repoPath(this.#options.root, this.#options.engine.dataDir, project.repo);
    const head = (await git(mirror, "rev-parse", "--verify", `refs/heads/${change.branch}^{commit}`)).trim();
    const base = (await git(mirror, "rev-parse", "--verify", `refs/heads/${change.base}^{commit}`)).trim();
    const behind = (await git(mirror, "merge-base", head, base)).trim() !== base;
    return { head, base, behind, conflicts: behind && (await mergeConflicts(mirror, head, base)) };
  }

  /**
   * A delivered change request: a person's /convey revise starts a revision; a merge or a close is recorded; a target
   * branch that moved and merges cleanly is merged in, with no agent, once its gates pass. Failed checks, conflicts and a
   * merge that fails the gates are told to the ticket once, offering the command. No agent works unasked.
   */
  async #follow(run: RunRow, project: Project, tracker: Tracker, loaded: Awaited<ReturnType<typeof loadDefinitions>>): Promise<void> {
    const { engine, scheduler, root } = this.#options;
    const events = await engine.store.events(run.runId);
    const delivery = events.findLast((e) => e.type === "step.finished" && e.payload.kind === "deliver" && e.payload.status === "succeeded")
      ?.payload.output as { branch?: string } | undefined;
    if (!delivery?.branch) return;
    const branch = delivery.branch;
    const forge = tracker.forge;
    const change = await forge.findChangeRequest(branch);
    if (!change) return;
    const had = await this.#revisions(project, run.ticket, branch);

    if ((change.state ?? "open") !== "open") {
      const people = (await forge.commits(change)).filter((c) => !isOwnEmail(c.authorEmail)).length;
      const seen = Math.max(0, ...events.filter((e) => e.type === "change.observed").map((e) => Number(e.payload.peopleCommits)));
      await engine.store.append(run.runId, {
        type: "change.outcome",
        payload: { state: change.state, peopleCommits: Math.max(people, seen), revisions: had.used, url: change.url },
      });
      return;
    }

    const commits = (await forge.commits(change)).filter((c) => !isOwnEmail(c.authorEmail)).length;
    const seen = Math.max(0, ...events.filter((e) => e.type === "change.observed").map((e) => Number(e.payload.peopleCommits)));
    if (commits > seen) await engine.store.append(run.runId, { type: "change.observed", payload: { peopleCommits: commits } });
    // A vendor delivery takes no `/convey revise` and no catch-up, nor the notices that offer them.
    if (!takesRevisions(workflowOf(loaded.definitions, project.id, run.workflow))) return;

    const standing = await this.#standing(project, change);
    const { head } = standing;
    if (await this.#revise(run, project, tracker, loaded, change, events, had, standing)) return;
    if (had.active) return;

    // Tried once for each pair of commits, whatever came of it.
    const tried = had.runs.find((r) => r.run.workflow === CATCH_UP && sameCommits(r.revise, standing));
    if (standing.behind && !standing.conflicts && !tried) {
      const original = (await engine.manifest(run.runId)).ticket;
      // So that the old commits cannot merge under the run; its successful delivery turns auto-merge on again.
      await forge.stopAutoMerge?.(change);
      scheduler.submit(await engine.createRun({
        loaded, root, project: project.id, base: head, workflow: CATCH_UP,
        ticket: {
          id: original.id, title: original.title, body: `Bring ${change.url} up to date with ${change.base}.`, comments: [], labels: original.labels,
          priority: original.priority, branch, revise: { head, round: had.used, catchUp: "merge", merge: standing.base },
        },
      }));
      return;
    }

    // Failed checks, conflicts and a merge that failed are told once for the commit they were found on.
    const told = (kind: string) => events.some((e) => e.type === "change.reported" && e.payload.kind === kind && e.payload.head === head);
    const tell = async (kind: string, lines: string[]) => {
      const key = `${run.runId}:${kind}:${head}`;
      await tracker.source.comment(run.ticket, [
        ...lines, "", `Reply \`/convey revise\` to have Conveyor fix it. Conveyor does nothing until then.`, "", "<details><summary>For agents</summary>", "",
        `Run: ${run.runId}`, `Branch: ${branch}`, `Commit: ${head}`, `Change request: ${change.url}`, "", "</details>", "",
      ].join("\n"), key);
      await engine.store.append(run.runId, { type: "change.reported", payload: { kind, head } });
    };
    if (!told("ci")) {
      // A refused read of the checks leaves them untold, shows in status, and goes on to the conflict notice.
      const failed = await forge.failedChecks({ ...change, headSha: head }).catch((error: Error) => {
        this.#ticketFailed(project, run.ticket, `the checks of ${change.url} could not be read: ${error.message}`);
        return [];
      });
      if (failed.length) await tell("ci", [`Checks failed on ${change.url}: ${failed.map((f) => f.name).join(", ")}.`]);
    }
    if (standing.conflicts && !told("conflict")) await tell("conflict", [`${change.url} conflicts with ${change.base}.`]);
    if (tried && stoppedShort(tried.run) && !told("catch-up")) {
      const triedEvents = await engine.store.events(tried.run.runId);
      const end = triedEvents.findLast((e) => e.type === "run.finished")!.payload;
      const failures = (end.stopped?.output as { failures?: string[] } | null | undefined)?.failures ?? [];
      const found = diagnose(triedEvents);
      await tell("catch-up", [failures.length
        ? `${change.url} merges cleanly with the newest ${change.base}, but the two fail together: ${failures.join(", ")}. The merge was not pushed.`
        : `Conveyor could not bring ${change.url} up to date with ${change.base}. Nothing was pushed.`, ...(found ? ["", ...diagnosisLines(found, "bold")] : [])]);
    }
  }

  /** Reads /convey revise from approvers on the ticket and on the change request; starts a revision for the first one. */
  async #revise(
    run: RunRow, project: Project, tracker: Tracker, loaded: Awaited<ReturnType<typeof loadDefinitions>>, change: ChangeRequest,
    events: Event[], had: Revisions, standing: Standing,
  ): Promise<boolean> {
    const { engine, scheduler } = this.#options;
    const approvers = await this.#approvers(project, tracker);
    if (!approvers.size) return false;
    const onChange: TicketComment[] = (await tracker.forge.comments(change)).map((c) => ({ ...c, id: `cr:${c.id}` }));
    const comments = [...(await tracker.source.comments!(run.ticket)), ...onChange];
    const used = new Set(events.filter((e) => e.type === "ticket.command").map((e) => String(e.payload.comment)));
    const given = readCommands(comments, { approvers, from: run.finishedAt ?? run.createdAt, used })
      .filter((g) => g.command.name === "revise");
    if (!given.length) return false;
    const note = (g: Given, outcome: "applied" | "ignored", reason?: string) =>
      engine.store.append(run.runId, {
        type: "ticket.command",
        payload: { comment: g.comment.id, author: g.comment.authorId, command: "revise", outcome, ...(reason && { reason }) },
      });
    const here = had.runs.filter((r) => sameCommits(r.revise, standing));
    const merging = had.runs.some((r) => r.run.workflow === CATCH_UP && r.run.finishedAt === null);
    // Git or the gates need an agent to bring the branch up to date. Uncounted once for each pair of commits, so that
    // asking again and again for the same two is still bounded.
    const catchingUp = standing.behind && (standing.conflicts || here.some((r) => r.run.workflow === CATCH_UP && stoppedShort(r.run)))
      && !here.some((r) => r.revise.catchUp === "agent" && r.run.state !== "cancelled");
    const count = had.used;
    let busy = had.active;
    for (const one of given) {
      const text = (one.command as { text: string }).text;
      // Nobody asked for the merge under way, so it loses nobody's command: the command is read again once it is done.
      if (merging) return true;
      if (busy) {
        await note(one, "ignored", "a revision is already under way");
        continue;
      }
      if (!text && !standing.conflicts && !(await this.#open(tracker, change, standing.head))) {
        // Nothing to do but catch up, which needs no agent unless the gates have failed on it.
        if (standing.behind && !here.length) return false;
        const merged = !standing.behind && await this.#mergedBy(project, had, standing.head);
        if (merged) {
          await this.#answer(run, tracker, change, one, `${change.url} holds the newest ${change.base}, and its gates passed on the two together. No agent was needed, so no revision was used.`, `${run.runId}:caught-up:${standing.head}`);
          await note(one, "applied");
          continue;
        }
      }
      if (count >= MAX_REVISIONS && !catchingUp) {
        // Answered before it is noted: a reply that could not be posted is tried again at the next poll.
        await this.#answer(run, tracker, change, one,
          `Conveyor has made ${MAX_REVISIONS} revisions to ${change.url}, the most it makes. Catching up with ${change.base} is not counted and goes on. Push further changes to the branch yourself, or close it and add \`conveyor:ready\` for a new run.`,
          `${run.runId}:limit`);
        await note(one, "ignored", `${MAX_REVISIONS} revisions are used`);
        continue;
      }
      // The revision carries its command's id, so a restart between its start and the note starts nothing twice.
      let runId = await this.#revisionOf(project, run.ticket, change.branch, one.comment.id);
      if (!runId) {
        try {
          runId = await this.#startRevision(run, project, tracker, loaded, change, standing, text, catchingUp ? count : count + 1, catchingUp, one.comment.id);
        } catch (error) {
          // The command is not used: it is tried again at the next poll, and the reply is posted once.
          const why = (error as Error).message;
          this.#ticketFailed(project, run.ticket, `/convey revise could not start: ${why}`);
          await tracker.source.comment(run.ticket, [
            `Conveyor could not start that revision: ${why.split("\n")[0]!.slice(0, 300)}`, "",
            "The command is not used up: it is tried again at the next poll. Nothing was pushed.", "",
            "<details><summary>For agents</summary>", "", `Run: ${run.runId}`, `Comment: ${one.comment.id}`, "", "</details>", "",
          ].join("\n"), `${run.runId}:revise-failed:${one.comment.id}`);
          return false;
        }
      }
      await note(one, "applied");
      scheduler.submit(runId);
      busy = true;
    }
    return busy;
  }

  /** Whether the change request itself asks for work: an open review thread, or a check that failed. */
  async #open(tracker: Tracker, change: ChangeRequest, head: string): Promise<boolean> {
    const some = (found: unknown[]) => found.length > 0;
    // What cannot be read may hold work: the revision goes on and says so.
    const unread = () => true;
    return (await tracker.forge.threads(change).then(some, unread)) || tracker.forge.failedChecks({ ...change, headSha: head }).then(some, unread);
  }

  /** Whether this commit is a merge of the target branch that Conveyor made with no agent. */
  async #mergedBy(project: Project, had: Revisions, head: string): Promise<boolean> {
    const mirror = repoPath(this.#options.root, this.#options.engine.dataDir, project.repo);
    const parents = (await git(mirror, "rev-list", "--parents", "-n", "1", head)).trim().split(" ").slice(1).join(" ");
    return had.runs.some((r) => r.run.workflow === CATCH_UP && r.run.state === "delivered" && `${r.revise.head} ${r.revise.merge}` === parents);
  }

  /** Answers a command on the change request, and on the ticket too when it was given there. Once for each key. */
  async #answer(run: RunRow, tracker: Tracker, change: ChangeRequest, one: Given, text: string, key: string): Promise<void> {
    await tracker.forge.comment(change, text, key);
    if (!one.comment.id.startsWith("cr:")) await tracker.source.comment(run.ticket, text, key);
  }

  /** The revision already started for this command, if any. */
  async #revisionOf(project: Project, ticket: string, branch: string, command: string): Promise<string | null> {
    const { engine } = this.#options;
    for (const run of await engine.store.runs()) {
      if (!bothNames(project.id).includes(run.project) || run.ticket !== ticket || !isRevision(run.workflow)) continue;
      const m = (await engine.manifest(run.runId)).ticket;
      if (m.branch === branch && m.revise?.command === command) return run.runId;
    }
    return null;
  }

  async #startRevision(
    run: RunRow, project: Project, tracker: Tracker, loaded: Awaited<ReturnType<typeof loadDefinitions>>, change: ChangeRequest,
    standing: Standing, said: string, round: number, catchUp: boolean, command: string,
  ): Promise<string> {
    const { engine, root } = this.#options;
    const mirror = repoPath(root, engine.dataDir, project.repo);
    // Always worked on together with the newest target branch: a branch can merge cleanly and still not build with it.
    const { head, base, behind, conflicts } = standing;
    const original = (await engine.manifest(run.runId)).ticket;
    const events = await engine.store.events(run.runId);
    const past = history(events);
    const plan = runStanding(events).plan?.output;
    const implemented = past.findLast((r) => r.step === "implement" && r.status === "succeeded")?.output;
    const pages = project.browser ? pagesOf(plan, implemented) : [];
    // A refused read of the checks must not stop a revision: it goes on without them, and says so.
    let checksUnread: string | undefined;
    const checks = await tracker.forge.failedChecks({ ...change, headSha: head }).catch((error: Error) => {
      checksUnread = error.message.split("\n")[0]!.slice(0, 300);
      return [];
    });
    const body = reviseBody({
      ticket: original, plan: (plan ?? null) as any, diff: await changeDiff(mirror, head, base),
      threads: await tracker.forge.threads(change), checks, ...(checksUnread && { checksUnread }),
      said, base: change.base, behind, conflicts, round, catchUp,
    });
    const ticket: Ticket = {
      id: original.id, title: original.title, body, comments: [], labels: original.labels, priority: original.priority,
      branch: change.branch,
      revise: { head, round, ...(catchUp && { catchUp: "agent" as const }), command, originalBase: base, ...(pages.length && { pages: pages as unknown as Json[] }), ...(behind && { merge: base }), ...(checksUnread && { checksUnread }) },
    };
    // So that the old commits cannot merge under the revision; its successful delivery turns auto-merge on again.
    await tracker.forge.stopAutoMerge?.(change);
    return engine.createRun({
      loaded, root, project: project.id, ticket, base: head,
      workflow: `${behind ? "revise-and-merge-base" : "revise-merge-request"}${project.browser ? "-browser" : ""}`,
    });
  }

  async #take(id: string, project: Project, tracker: Tracker, loaded: Awaited<ReturnType<typeof loadDefinitions>>): Promise<void> {
    const { engine, scheduler, root } = this.#options;
    for (const run of await engine.store.runs()) {
      if (!bothNames(project.id).includes(run.project) || !sameTicket(run.ticket, id, project)) continue;
      // Under way, or ended and not yet told: the ready label is not a new request.
      if (run.finishedAt === null || !told(await engine.store.events(run.runId))) return;
    }
    // A list can lag behind a label that was just removed; the ticket itself does not.
    const found = await tracker.source.get(id);
    if (!found?.open || !hasEitherName(found.ticket.labels, tracker.label)) return;
    const source = tracker.source;
    if (source instanceof GitLabTickets && source.shared) {
      // A shared ticket repository: the ticket goes to the project its `Repo:` line names, decided here only, at its start.
      const route = routeTicket(found.ticket.body, project, Object.values(loaded.definitions.projects), source.server);
      if ("to" in route) {
        if (route.to.id !== project.id) return;
      } else {
        // Keyed without the project, so each project polling this repository finds the one comment already there.
        await source.comment(id, repoRefusalText(route.refuse, route.lines, String(project.tracker?.ticketRepository), source.server) + mention(project),
          `repo-line:${route.refuse}:${hashOf(route.lines.join("\n")).slice(0, 16)}`);
        await source.setLabels(id, { add: [LABELS.needsPerson], remove: carried(found.ticket.labels, [tracker.label]) });
        return;
      }
    }

    const refused = await workflowRefusal(tracker.forge, found.ticket);
    if (refused) {
      // Keyed by the words, so that the same ticket labelled again is not told twice and a reworded one is told anew.
      await tracker.source.comment(id, refusedText(refused.why, refused.words) + mention(project), `workflows:${hashOf(refused.words).slice(0, 16)}`);
      await tracker.source.setLabels(id, { add: [LABELS.needsPerson], remove: carried(found.ticket.labels, [tracker.label]) });
      return;
    }

    await tracker.forge.mirror(repoPath(root, engine.dataDir, project.repo));
    // A change request that was closed unmerged is over: the next run takes a branch of its own. An earlier one may
    // be on a branch named by either of the project's ticket prefixes, and by either product name.
    const other = otherTicketPrefix(project);
    const number = projectTicketNumber(found.ticket.id, project);
    const ids = [found.ticket.id, ...(other && number !== null ? [`${other}-${number}`] : [])];
    const firsts = ids.map((as) => branchName({ ...found.ticket, id: as }));
    let branch = firsts[0]!;
    for (let n = 2; ; n++) {
      const suffix = branch.slice(firsts[0]!.length);
      const names = firsts.flatMap((first) => bothNames(`${first}${suffix}`));
      const earlier = (await Promise.all(names.map((name) => tracker.forge.findChangeRequest(name)))).filter((change) => change !== null);
      const standing = earlier.find((change) => (change.state ?? "open") !== "closed");
      if (standing) {
        // Another run of it would be refused at delivery, after its model calls were spent.
        const noun = tracker.forge.noun ?? "pull request";
        const said = standing.state === "merged" ? `a merged ${noun}` : `a ${noun}`;
        await tracker.source.comment(id, `Not started: branch \`${standing.branch}\` already has ${said}: ${standing.url}`, branch);
        await tracker.source.setLabels(id, { add: [LABELS.review], remove: carried(found.ticket.labels, [tracker.label]) });
        return;
      }
      const mirror = repoPath(root, engine.dataDir, project.repo);
      if (!earlier.length && !(await Promise.all(names.map((name) => branchExists(mirror, name)))).includes(true)) break;
      branch = `${firsts[0]}-${n}`;
    }
    const ticket = branch === firsts[0] ? found.ticket : { ...found.ticket, branch };
    const runId = await engine.createRun({ loaded, root, project: project.id, ticket, tracked: true });
    scheduler.submit(runId);
    await this.#waits(runId, id, project, tracker);
    await this.#markRunning(id, found.ticket.labels, tracker);
    await this.#moment(id, "start", found.ticket.labels, project, tracker);
    const assignee = project.tracker?.assignee;
    if (typeof assignee === "string" && assignee) await tracker.source.assign?.(id, assignee);
  }
}

/** The comment on a ticket whose run was cancelled because its planner linked it to tickets that should land first. */
const plannedRelinkText = (ticket: string, blockers: { ticket: string; why?: string }[]): string => [
  `Cancelled because planning found this ticket should wait for ${listed(blockers.map((b) => b.ticket))}:`, "",
  ...blockers.map((b) => (b.why ? `- ${b.ticket}: ${b.why}` : `- ${b.ticket}`)), "",
  "It will be planned again, from the merged code, once they land; nothing needs doing.", "",
  "To build it without waiting, run:", "", "```", ...blockers.map((b) => `convey unlink ${ticket} --after ${b.ticket}`), "```", "",
].join("\n");

/** The comment on a ticket that is not started because its change could not be pushed. */
const refusedText = (why: string, words: string): string => [
  "Not started: this ticket needs a workflow change that Conveyor cannot push. Nothing was spent.", "",
  `- Found in the ticket: "${words}"`,
  `- ${why}`,
  "- Make that change by hand. For the rest, take those words out of the ticket and label it again.",
  "",
].join("\n");

/** Why a run was stopped at its plan, when the plan changes a workflow file the forge refuses. */
const refusedPlan = (events: Event[]): { files: string[]; why: string } | undefined =>
  events.findLast((e) => e.type === "ticket.refused")?.payload as { files: string[]; why: string } | undefined;

/**
 * What a failed or needs_person run's comment says under its headline: why it stopped and what to do, from the kernel's
 * diagnosis; and, for agents, the failing gates, the blocking findings and the reason in full, without secrets or paths.
 */
export function stoppedText(events: Event[]): { lines: string[]; agents: string[] } {
  const finished = events.findLast((e) => e.type === "run.finished")!.payload;
  const stopped = finished.stopped?.output as { failures?: string[]; blocking?: string[]; rules?: RuleResult } | undefined;
  const found = diagnose(events);
  const agents = [
    ...(stopped?.failures?.length ? [`Failing gates: ${stopped.failures.join(", ")}`] : []),
    ...(stopped?.rules?.findings ?? []).filter((f) => f.mode === "block").map((f) => `Rule ${f.rule}: ${f.path}, ${f.reason}`),
    ...(stopped?.blocking ?? []).map((b) => `Blocking: ${b}`),
    `Reason: ${unpath(redact(String(finished.reason))).split("\n")[0]!.slice(0, 600)}`,
  ];
  return { lines: found ? ["", ...diagnosisLines(found, "bold")] : [], agents: agents.map((l) => unpath(redact(l))) };
}

/** The comment for a site-check that found nothing offered, by the CMS it names. */
const nothingText = (cms?: string) =>
  `Nothing to update: ${cms === "drupal" ? "Drupal core, modules and themes are" : "WordPress core and plugins are"} current. No merge request was opened.`;
/** The output of a site-check step of the run that found nothing offered, if any. */
const nothingToUpdate = (events: Event[]): { cms?: string } | undefined => events.find((e) =>
  e.type === "step.finished" && e.payload.kind === "site-check" && e.payload.status === "succeeded" && (e.payload.output as { nothing?: boolean } | null)?.nothing === true)
  ?.payload.output as { cms?: string } | undefined;

/** Why a site update failed, when its run stopped at a site-verdict step: each failing page and each item still pending. */
function verdictLines(events: Event[]): string[] {
  const stopped = events.findLast((e) => e.type === "run.finished")?.payload.stopped as { step: string; output?: SiteVerdict | null } | undefined;
  const kind = stopped && events.findLast((e) => e.type === "step.finished" && e.step === stopped.step)?.payload.kind;
  if (kind !== "site-verdict" || !stopped?.output) return [];
  const { pages = [], pending = [] } = stopped.output;
  return ["", ...pages.map((p) => `- ${p.name}: ${p.reason}`), ...pending.map((p) => `- ${p.name}: ${p.version} → ${p.offered ?? "no version offered"}, ${p.reason}`)]
    .map((l) => unpath(redact(l)));
}

/**
 * The comment a run's end leaves on its ticket. The diagnosis takes local paths and secrets out of errors of the engine.
 * `evidence`, a security update's proof, goes under the headline in place of the failing pages alone.
 */
export function endText(run: RunRow, events: Event[], noun: string = "pull request", evidence?: string[]): string {
  const steps = history(events);
  const delivery = events.findLast((e) => e.type === "step.finished" && e.payload.kind === "deliver" && e.payload.status === "succeeded");
  const refused = refusedPlan(events);
  const stop = run.state === "needs_person" || run.state === "failed" ? stoppedText(events) : { lines: [], agents: [] };
  const proof = evidence ? ["", ...evidence] : [];
  const lines = run.state === "delivered" && !delivery && nothingToUpdate(events) ? [nothingText(nothingToUpdate(events)!.cms)] :
    run.state === "cancelled" && refused ? [
      "Conveyor stopped before building: the plan changes workflow files that Conveyor cannot push. Nothing was delivered.", "",
      `- Files: ${refused.files.map((f) => `\`${f}\``).join(", ")}`, `- ${refused.why}`,
      "- Make that change by hand. For the rest, say in the ticket to leave those files unchanged and label it again.",
    ]
    : run.state === "delivered" ? [`Conveyor opened a ${noun}: ${(delivery?.payload.output as { url: string } | undefined)?.url ?? "none"}`, ...proof]
    : run.state === "cancelled" ? ["Conveyor cancelled this run. Nothing was delivered.", ...proof]
    : run.state === "needs_person" ? ["Conveyor stopped and needs a person. Nothing was delivered.", ...(evidence ? proof : verdictLines(events)), ...stop.lines]
    : ["Conveyor's run failed. Nothing was delivered.", ...proof, ...stop.lines];
  return [
    ...lines,
    "",
    "<details><summary>For agents</summary>",
    "",
    `Run: ${run.runId}`,
    `State: ${run.state}`,
    `Workflow: ${run.workflow}`,
    ...stop.agents,
    "",
    ...steps.map((s) => `- ${s.step}: ${s.status}`),
    "",
    "</details>",
    "",
  ].join("\n");
}

export { planId };

/** The commands that answer a gate, as a list. */
const answers = (run: RunRow, gate: GateRow, form: Project["approval"] = "command"): string[] => (gate.choices.includes("approve")
  ? [
    `- Approve: \`/convey approve ${planId(run, gate)}\`${form === "command" ? "" : ", or react with 👍 to this plan's comment"}${form === "plain-words" ? ", or write the comment `Plan approved`" : ""}`, "- Reject, with the reason: `/convey reject <reason>`", "- Stop: `/convey cancel`"]
  : ["- Answer: `/convey answer <text>`", "- Stop: `/convey cancel`"]);

/** The reply to a comment that did not answer a waiting gate. */
export function helpText(run: RunRow, gate: GateRow, why: string, form?: Project["approval"]): string {
  return [
    `${why} ${gate.choices.includes("approve") ? "The plan still waits for approval." : "The question still waits for an answer."}`,
    "",
    ...answers(run, gate, form),
    "",
    "Write it as a new comment that starts with the command. An edited comment does not count.",
    "",
    "<details><summary>For agents</summary>",
    "",
    `Run: ${run.runId}`,
    `Step: ${gate.step} (visit ${gate.visit})`,
    "",
    "</details>",
    "",
  ].join("\n");
}

/** The line's whole sentences that fit in `limit` characters; when not even the first does, its whole words and an ellipsis. */
function shortened(line: string, limit: number): string {
  if (line.length <= limit) return line;
  let end = 0;
  for (const { index, segment } of new Intl.Segmenter("en", { granularity: "sentence" }).segment(line)) {
    if (index + segment.trimEnd().length > limit) break;
    end = index + segment.length;
  }
  if (end) return line.slice(0, end).trimEnd();
  const space = line.lastIndexOf(" ", limit - 1);
  return `${line.slice(0, space > 0 ? space : limit - 1).trimEnd()}…`;
}

/** The first line of a plan that goes on by the label. */
const goingText = (fast: FastDecision): string =>
  `Conveyor's plan goes on without waiting: \`${fast.label}\` was added${fast.by ? ` by @${fast.by}` : ""}, an approver, before the plan was ready.`;
const keptText = (fast: FastDecision): string => `\`${fast.label}\` does not apply: ${fast.reason}.`;

/** The short comment for a decision about the label that was made after the plan's own comment. */
function lateText(run: RunRow, gate: GateRow, fast: FastDecision): string {
  return [
    ...(fast.outcome === "given" ? [goingText(fast), "", "- Stop it: `/convey cancel`"] : [keptText(fast), "", "The plan still waits for approval."]),
    "", "<details><summary>For agents</summary>", "", `Run: ${run.runId}`, `Step: ${gate.step} (visit ${gate.visit})`, "", "</details>", "",
  ].join("\n");
}

/** The comment for a plan Conveyor went ahead with by itself, as it lists no protected files and asks nothing. */
export function goingAheadText(run: RunRow, gate: GateRow, base?: string): string {
  const lines = gate.question.split("\n");
  return [
    "Conveyor is going ahead with this plan.",
    "",
    ...lines.slice(0, 2).map((l) => shortened(l, 300)),
    ...lines.filter((l) => /^(Acceptance points|Pages to look at in a browser): /.test(l)).map((l) => shortened(l, 400)),
    ...(base ? ["", `The change will be based on \`${base}\` and delivered to it.`] : []),
    "",
    "- Stop it: `/convey cancel`",
    "",
    "<details><summary>For agents</summary>",
    "",
    `Run: ${run.runId}`,
    `Step: ${gate.step} (visit ${gate.visit})`,
    "Approved by: Conveyor, as the plan lists no protected files",
    "",
    "~~~~text",
    gate.question,
    "~~~~",
    "",
    "</details>",
    "",
  ].join("\n");
}

/** The comment a waiting gate leaves: a short summary for people, the rest collapsed for agents. */
export function askText(run: RunRow, gate: GateRow, commands: boolean, base?: string, form?: Project["approval"], protect?: { files: string[]; typed: boolean }, fast?: FastDecision): string {
  const lines = gate.question.split("\n");
  const question = gate.choices.includes("answer");
  const id = planId(run, gate);
  const going = fast?.outcome === "given";
  const how = going ? ["- Stop it: `/convey cancel`"] : !commands
    ? ["- Answer with the CLI or MCP: only approvers named in the project file can answer here, and none are."]
    : answers(run, gate, form);
  const unlisted = PROTECT_STEPS.includes(gate.step);
  const files = protect?.files ?? [];
  return [
    going ? goingText(fast!)
    : question ? "Conveyor has a question." : unlisted ? "Conveyor stopped: the change touches protected files the plan did not list." : "Conveyor needs the plan approved.",
    "",
    ...lines.slice(0, 2).map((l) => shortened(l, 300)),
    // The acceptance points and the pages to photograph are part of what the thumbs-up approves.
    ...lines.filter((l) => /^(Acceptance points|Pages to look at in a browser): /.test(l)).map((l) => shortened(l, 400)),
    ...(files.length ? [
      "", `Protected files this plan lists: ${files.map((f) => `\`${f}\``).join(", ")}.`,
      ...(protect!.typed
        ? ["Approving allows them only with the allow line. Copy both lines into one new comment:", "", "```", `/convey approve ${id}`, allowLine(files), "```"]
        : ["Approving the plan allows exactly these files, and no others."]),
    ] : []),
    ...(fast?.outcome === "kept" ? ["", keptText(fast)] : []),
    ...(unlisted ? ["", "Yes allows exactly those files and the run goes on. No sends them to the fixer to undo."] : []),
    ...(base && !question && !unlisted ? ["", `The change will be based on \`${base}\` and delivered to it.`] : []),
    "",
    ...how,
    "",
    "<details><summary>For agents</summary>",
    "",
    `Run: ${run.runId}`,
    `Step: ${gate.step} (visit ${gate.visit})`,
    `Plan: ${id}`,
    `Choices: ${gate.choices.join(", ")}`,
    `Open until: ${new Date(gate.expiresAt).toISOString()}`,
    `CLI: \`convey gate answer ${run.runId} ${gate.step} --choice ${gate.choices[0]}\``,
    "",
    "~~~~text",
    gate.question,
    "~~~~",
    "",
    "</details>",
    "",
  ].join("\n");
}

/** Whether the mirror has a branch of this name, which a delivery would be refused for. */
async function branchExists(mirror: string, branch: string): Promise<boolean> {
  return git(mirror, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`).then(() => true, () => false);
}

/** The short comment a revision's end leaves on its ticket. */
export function reviseText(run: RunRow, events: Event[], pictures: Posted = NO_PICTURES): string {
  const manifest = events[0]!.payload.manifest as { ticket: Ticket };
  const steps = history(events);
  const delivery = events.findLast((e) => e.type === "step.finished" && e.payload.kind === "deliver" && e.payload.status === "succeeded");
  const stop = run.state === "needs_person" || run.state === "failed" ? stoppedText(events) : { lines: [], agents: [] };
  const summary = (steps.findLast((s) => s.step === "revise")?.output as { summary?: string } | undefined)?.summary ?? "";
  const round = manifest.ticket.revise?.round ?? 0;
  const catchUp = !!manifest.ticket.revise?.catchUp;
  const named = catchUp ? "bringing the branch up to date" : `revision ${round}`;
  const { branch: to = "the branch", oversize } = (delivery?.payload.output ?? {}) as { branch?: string; oversize?: string };
  const lines =
    run.state === "delivered" ? [
      catchUp ? `Conveyor brought ${to} up to date with its target branch. It is not counted: ${round} of ${MAX_REVISIONS} revisions are used.` : `Conveyor pushed revision ${round} of ${MAX_REVISIONS} to ${to}.`,
      ...(summary ? [summary.split("\n")[0]!.slice(0, 300)] : []), ...(oversize ? [oversize] : [])]
    : run.state === "cancelled" ? [`Conveyor cancelled ${named}. Nothing was pushed.`]
    : run.state === "needs_person" ? [`Conveyor could not finish ${named} and needs a person. Nothing was pushed.`, ...stop.lines]
    : [catchUp ? "Conveyor failed at bringing the branch up to date. Nothing was pushed." : `Conveyor's revision ${round} failed. Nothing was pushed.`, ...stop.lines];
  const unread = manifest.ticket.revise?.checksUnread;
  if (unread) lines.push(...(stop.lines.length ? [""] : []), `Conveyor could not read the failed checks (${unread}), so this revision was made without them.`);
  const madeUp = run.state === "delivered" ? madeUpData(steps.map((s) => s.output)) : [];
  return [
    ...lines, ...(pictures.line ? [`Browser: ${pictures.line}`] : []), ...(madeUp.length ? ["", ...madeUpText(madeUp).slice(0, -1)] : []), ...(pictures.section.length ? ["", ...pictures.section] : []),
    "", "<details><summary>For agents</summary>", "", `Run: ${run.runId}`, `State: ${run.state}`, `Workflow: ${run.workflow}`, ...stop.agents, "",
    ...(pictures.agents.length ? [...pictures.agents, ""] : []), ...captureText(madeUp),
    ...steps.map((s) => `- ${s.step}: ${s.status}`), "", "</details>", "",
  ].join("\n");
}
