// Starts waiting runs: the most urgent ticket first; at one priority a revision of a
// delivered change before a new ticket, then the oldest; within a global limit and each project's own.
import { bothNames } from "./names.ts";
import type { Engine } from "./engine.ts";
import { LINKS_RUN, type RunRow } from "./journal.ts";
import { openLinks, waitsFor, type Link } from "./links.ts";
import type { RunState } from "./types.ts";
import { CAP_REASON, holdCause, LINKS_REASON, OUTAGE_REASON, runKind, standing } from "./standing.ts";

export { CAP_REASON, OUTAGE_REASON };

/** Runs at once, when nothing sets another number. */
export const DEFAULT_CONCURRENCY = 2;

const DAY_MS = 86_400_000;
/** How often a held run is looked at again, as the day's spending ages out. */
const HELD_RECHECK_MS = 60_000;

export interface SchedulerOptions {
  concurrency?: number;
  onError?: (error: Error) => void;
  /**
   * List-price dollars the agent steps may spend in 24 hours. Once the last 24 hours reach it, no new run
   * starts; runs that have started finish, and no diagnosis of a failed run is asked for. Unset: the engine's cap.
   */
  dailyCapUsd?: number;
  now?: () => number;
}

export class Scheduler {
  #engine: Engine;
  #concurrency: number;
  #submitted = new Set<string>();
  #again = new Set<string>();
  #wake: (() => void) | undefined;
  #serving = false;
  #driving = new Map<string, Promise<void>>();
  #onError: (error: Error) => void;
  #cap: number | undefined;
  #now: () => number;
  #timer: NodeJS.Timeout | undefined;

  constructor(engine: Engine, options: SchedulerOptions = {}) {
    this.#engine = engine;
    this.#cap = options.dailyCapUsd ?? engine.dailyCapUsd;
    this.#now = options.now ?? Date.now;
    this.#concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    this.#onError = options.onError ?? (() => {});
  }

  get dailyCapUsd(): number | undefined {
    return this.#cap;
  }

  /**
   * For a long-lived process: drives this run as soon as the limits allow, in one
   * queue with every other submitted run. A run submitted again, after a gate is
   * answered or to resume it, is looked at again.
   */
  submit(runId: string): void {
    this.#submitted.add(runId);
    this.#again.add(runId);
    this.#wake?.();
    void this.#serve();
  }

  /**
   * Resolves once this scheduler is not driving the run. A run is recorded as
   * waiting before its workspace is gone, and until then it takes no answer.
   */
  async settled(runId: string): Promise<void> {
    await this.#driving.get(runId);
  }

  async #serve(): Promise<void> {
    if (this.#serving) return;
    this.#serving = true;
    try {
      // A run submitted while #later() reads the run list finds #serving still set, so it is looked for after that too.
      do {
        while (this.#again.size) await this.drain(this.#submitted);
        await this.#later();
      } while (this.#again.size);
    } catch (error) {
      this.#again.clear();
      this.#onError(error as Error);
    } finally {
      this.#serving = false;
    }
  }

  /** Looks again when a parked run's limit lifts, and as held runs' spending ages out. */
  async #later(): Promise<void> {
    clearTimeout(this.#timer);
    let at = Infinity;
    for (const run of await this.#engine.store.runs()) {
      if (!this.#submitted.has(run.runId)) continue;
      if (run.state === "parked") at = Math.min(at, run.resumeAt ?? this.#now());
      else if (run.state === "queued" && holdCause(run.reason) !== null) at = Math.min(at, this.#now() + HELD_RECHECK_MS);
    }
    if (at === Infinity) return;
    // A timer holds at most 2^31 ms; an earlier look just finds the run still parked and sets it again.
    this.#timer = setTimeout(() => {
      for (const id of this.#submitted) this.#again.add(id);
      void this.#serve();
    }, Math.min(Math.max(at - this.#now(), 1000), 2 ** 31 - 1));
    this.#timer.unref();
  }

  /** The spending that holds new runs back, or null while the cap is not reached. */
  async #capReached(): Promise<{ spent: number; reason: string } | null> {
    if (this.#cap === undefined) return null;
    const spent = await this.#engine.store.spent(this.#now() - DAY_MS);
    if (spent < this.#cap) return null;
    return {
      spent,
      reason: `${CAP_REASON} $${this.#cap} reached: $${spent.toFixed(2)} spent in the last 24 hours at list price; no new run starts until it falls below the cap`,
    };
  }

  async #runnable(run: RunRow, cap: { spent: number; reason: string } | null, outage: boolean, links: Link[]): Promise<boolean> {
    if (run.state === "queued") {
      // A new run that has not started waits for its ticket's blockers; revisions and runs that went on are not held.
      const blockers = runKind(run.workflow) === "new" ? waitsFor(links, run.project, run.ticket) : [];
      if (blockers.length && !(await this.#engine.store.events(run.runId)).some((e) => e.type === "run.started")
        && !(await this.#engine.store.cancelRequested(run.runId))) {
        const reason = `${LINKS_REASON} ${blockers.map((b) => b.ticket).join(", ")}`;
        if (reason !== run.reason) {
          await this.#engine.store.append(run.runId, { type: "run.held", payload: { reason, cause: "links", waitsFor: blockers } });
        }
        return false;
      }
      // A parked run is the one that finds out when the model answers again.
      if (outage && !(await this.#engine.store.cancelRequested(run.runId))) {
        if (holdCause(run.reason) !== "outage") {
          await this.#engine.store.append(run.runId, {
            type: "run.held", payload: { cause: "outage", reason: `${OUTAGE_REASON}: no new run starts until it answers again` },
          });
        }
        return false;
      }
      if (!cap) return true;
      // Said once in the journal, where the run list, the stats and the web page read it.
      if (holdCause(run.reason) !== "cap") {
        await this.#engine.store.append(run.runId, {
          type: "run.held", payload: { cause: "cap", reason: cap.reason, capUsd: this.#cap, spentUsd: cap.spent },
        });
      }
      return false;
    }
    if (run.state === "running") return true;
    if (run.state === "parked") return (run.resumeAt ?? 0) <= this.#now() || (await this.#engine.store.cancelRequested(run.runId));
    if (run.state !== "waiting") return false;
    return (await this.#engine.store.cancelRequested(run.runId)) || (standing(await this.#engine.store.events(run.runId)).gate?.expired ?? true);
  }

  /** Drives every runnable run (or only those named) until none is left. */
  async drain(only?: readonly string[] | ReadonlySet<string>): Promise<Map<string, RunState>> {
    await this.#engine.start();
    // A set is read as it stands, so that submit() can add to a drain under way.
    const named: ReadonlySet<string> | undefined = only && (only instanceof Set ? only : new Set(only as readonly string[]));
    const states = new Map<string, RunState>();
    const active = new Map<string, { project: string; done: Promise<void> }>();
    const tried = new Set<string>();
    for (;;) {
      const woken = new Promise<void>((resolve) => (this.#wake = resolve));
      for (const runId of this.#again) {
        if (active.has(runId)) continue;
        tried.delete(runId);
        this.#again.delete(runId);
      }
      const waiting: RunRow[] = [];
      const cap = await this.#capReached();
      const outage = await this.#engine.store.outage();
      const links = openLinks(await this.#engine.store.events(LINKS_RUN));
      for (const run of await this.#engine.store.runs()) {
        if (tried.has(run.runId) || (named && !named.has(run.runId))) continue;
        if (await this.#runnable(run, cap, outage, links)) waiting.push(run);
      }
      // A revision or catch-up is short and finishes a change already made, so it does not queue behind new tickets.
      const revising = new Set<string>();
      for (const run of waiting) if ((await this.#engine.manifest(run.runId)).ticket.revise) revising.add(run.runId);
      waiting.sort((a, b) => a.priority - b.priority || Number(revising.has(b.runId)) - Number(revising.has(a.runId)) || a.createdAt - b.createdAt);
      for (const run of waiting) {
        if (this.#engine.stopping) break;
        if (active.size >= this.#concurrency) break;
        const limit = (await this.#engine.bundle(run.runId)).project.limits?.concurrent ?? this.#concurrency;
        if ([...active.values()].filter((a) => bothNames(run.project).includes(a.project)).length >= limit) continue;
        tried.add(run.runId);
        const done = this.#engine.drive(run.runId).then((state) => {
          states.set(run.runId, state);
        }, this.#onError).finally(() => {
          active.delete(run.runId);
          this.#driving.delete(run.runId);
        });
        this.#driving.set(run.runId, done);
        active.set(run.runId, { project: run.project, done });
      }
      if (!active.size) return states;
      await Promise.race([woken, ...[...active.values()].map((a) => a.done)]);
    }
  }
}
