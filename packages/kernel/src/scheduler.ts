// Starts waiting runs: the most urgent ticket first, then the oldest, within a
// global limit and each project's own.
import type { Engine } from "./engine.ts";
import type { RunRow } from "./journal.ts";
import type { RunState } from "./types.ts";

export class Scheduler {
  #engine: Engine;
  #concurrency: number;
  #submitted = new Set<string>();
  #again = new Set<string>();
  #wake: (() => void) | undefined;
  #serving = false;
  #driving = new Map<string, Promise<void>>();
  #onError: (error: Error) => void;

  constructor(engine: Engine, options: { concurrency?: number; onError?: (error: Error) => void } = {}) {
    this.#engine = engine;
    this.#concurrency = options.concurrency ?? 2;
    this.#onError = options.onError ?? (() => {});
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
      while (this.#again.size) await this.drain(this.#submitted);
    } catch (error) {
      this.#again.clear();
      this.#onError(error as Error);
    } finally {
      this.#serving = false;
    }
  }

  async #runnable(run: RunRow): Promise<boolean> {
    if (run.state === "queued" || run.state === "running") return true;
    if (run.state !== "waiting") return false;
    const open = (await this.#engine.store.gates(run.runId)).filter((g) => g.answeredAt === null);
    return (await this.#engine.store.cancelRequested(run.runId)) || open.every((g) => g.expiresAt < Date.now());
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
      for (const run of await this.#engine.store.runs()) {
        if (tried.has(run.runId) || (named && !named.has(run.runId))) continue;
        if (await this.#runnable(run)) waiting.push(run);
      }
      waiting.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
      for (const run of waiting) {
        if (this.#engine.stopping) break;
        if (active.size >= this.#concurrency) break;
        const limit = (await this.#engine.bundle(run.runId)).project.limits?.concurrent ?? this.#concurrency;
        if ([...active.values()].filter((a) => a.project === run.project).length >= limit) continue;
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
