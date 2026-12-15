// Starts waiting runs: the most urgent ticket first, then the oldest, within a
// global limit and each project's own.
import type { Engine } from "./engine.ts";
import type { RunRow } from "./journal.ts";
import type { RunState } from "./types.ts";

export class Scheduler {
  #engine: Engine;
  #concurrency: number;

  constructor(engine: Engine, options: { concurrency?: number } = {}) {
    this.#engine = engine;
    this.#concurrency = options.concurrency ?? 2;
  }

  async #runnable(run: RunRow): Promise<boolean> {
    if (run.state === "queued" || run.state === "running") return true;
    if (run.state !== "waiting") return false;
    const open = (await this.#engine.store.gates(run.runId)).filter((g) => g.answeredAt === null);
    return (await this.#engine.store.cancelRequested(run.runId)) || open.every((g) => g.expiresAt < Date.now());
  }

  /** Drives every runnable run (or only those named) until none is left. */
  async drain(only?: string[]): Promise<Map<string, RunState>> {
    await this.#engine.start();
    const states = new Map<string, RunState>();
    const active = new Map<string, { project: string; done: Promise<void> }>();
    const tried = new Set<string>();
    for (;;) {
      const waiting: RunRow[] = [];
      for (const run of await this.#engine.store.runs()) {
        if (tried.has(run.runId) || (only && !only.includes(run.runId))) continue;
        if (await this.#runnable(run)) waiting.push(run);
      }
      waiting.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
      for (const run of waiting) {
        if (active.size >= this.#concurrency) break;
        const limit = (await this.#engine.bundle(run.runId)).project.limits?.concurrent ?? this.#concurrency;
        if ([...active.values()].filter((a) => a.project === run.project).length >= limit) continue;
        tried.add(run.runId);
        const done = this.#engine.drive(run.runId).then((state) => {
          states.set(run.runId, state);
          active.delete(run.runId);
        });
        active.set(run.runId, { project: run.project, done });
      }
      if (!active.size) return states;
      await Promise.race([...active.values()].map((a) => a.done));
    }
  }
}
