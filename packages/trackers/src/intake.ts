// Takes labelled tickets from a tracker into runs, and tells the tracker how
// each run ended. Every tick reconciles the runs under way first, then reports
// ended ones, then starts new ones. What has been told is in the journal, so a
// restarted process neither starts nor tells anything twice.
import { resolve } from "node:path";
import {
  history, loadDefinitions, type Engine, type Event, type Forge, type Project, type RunRow, type Scheduler, type TicketSource,
} from "@foundry/kernel";
import { branchName } from "./deliver.ts";

export interface Tracker {
  source: TicketSource;
  forge: Forge & { mirror(dir: string): Promise<void> };
  /** The label that asks for a run. */
  label: string;
}

export const LABELS = { running: "foundry:running", review: "foundry:review", needsPerson: "foundry:needs-person" };
export const INTAKE_LABEL = "foundry:ready";

export interface IntakeOptions {
  engine: Engine;
  scheduler: Scheduler;
  /** The git repository holding factory/. */
  root: string;
  /** The project's tracker, or null when it names none that is watched. */
  tracker: (project: Project) => Tracker | null;
  /** Which run ticket ids came from a tracker. */
  owns: (ticketId: string) => boolean;
  intervalMs?: number;
  warn?: (message: string) => void;
}

export class Intake {
  #options: IntakeOptions;
  #warn: (message: string) => void;
  #timer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> = Promise.resolve();
  #stopped = false;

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

  async tick(): Promise<void> {
    const loaded = await loadDefinitions(this.#options.root);
    for (const project of Object.values(loaded.definitions.projects)) {
      try {
        const tracker = this.#options.tracker(project);
        if (tracker) await this.#project(project, tracker, loaded);
      } catch (error) {
        this.#warn(`project "${project.id}": ${(error as Error).message}`);
      }
    }
  }

  async #project(project: Project, tracker: Tracker, loaded: Awaited<ReturnType<typeof loadDefinitions>>): Promise<void> {
    const { engine, owns } = this.#options;
    const runs = async () => (await engine.store.runs()).filter((r) => r.project === project.id && owns(r.ticket));
    const each = async (list: Iterable<string | RunRow>, work: (item: any) => Promise<void>) => {
      for (const item of list) {
        try {
          await work(item);
        } catch (error) {
          this.#warn(`project "${project.id}", ${typeof item === "string" ? item : item.ticket}: ${(error as Error).message}`);
        }
      }
    };
    await each((await runs()).filter((r) => r.finishedAt === null), (run: RunRow) => this.#reconcile(run, tracker));
    await each((await runs()).filter((r) => r.finishedAt !== null), (run: RunRow) => this.#report(run, tracker));
    await each(await tracker.source.listReady(tracker.label), (id: string) => this.#take(id, project, tracker, loaded));
  }

  /** A run whose ticket was closed, or lost every label of Foundry's, is cancelled. */
  async #reconcile(run: RunRow, tracker: Tracker): Promise<void> {
    const { engine, scheduler } = this.#options;
    const found = await tracker.source.get(run.ticket);
    const labels = found?.ticket.labels ?? [];
    if (!found?.open || ![tracker.label, LABELS.running].some((l) => labels.includes(l))) {
      await engine.cancel(run.runId);
      return;
    }
    await this.#markRunning(run.ticket, labels, tracker);
    scheduler.submit(run.runId);
  }

  async #markRunning(id: string, labels: string[], tracker: Tracker): Promise<void> {
    const add = [LABELS.running].filter((l) => !labels.includes(l));
    const remove = [tracker.label, LABELS.review, LABELS.needsPerson].filter((l) => labels.includes(l));
    if (add.length || remove.length) await tracker.source.setLabels(id, { add, remove });
  }

  /** Tells the ticket how its run ended, once. */
  async #report(run: RunRow, tracker: Tracker): Promise<void> {
    const { engine } = this.#options;
    const events = await engine.store.events(run.runId);
    if (events.some((e) => e.type === "ticket.reported")) return;
    const found = await tracker.source.get(run.ticket);
    if (found) {
      await tracker.source.comment(run.ticket, endText(run, events), run.runId);
      const end = run.state === "delivered" ? LABELS.review : run.state === "cancelled" ? null : LABELS.needsPerson;
      const has = (l: string) => found.ticket.labels.includes(l);
      await tracker.source.setLabels(run.ticket, {
        add: end && !has(end) ? [end] : [],
        remove: [tracker.label, LABELS.running, LABELS.review, LABELS.needsPerson].filter((l) => l !== end && has(l)),
      });
    }
    await engine.store.append(run.runId, { type: "ticket.reported", payload: { state: run.state } });
  }

  async #take(id: string, project: Project, tracker: Tracker, loaded: Awaited<ReturnType<typeof loadDefinitions>>): Promise<void> {
    const { engine, scheduler, root } = this.#options;
    for (const run of await engine.store.runs()) {
      if (run.project !== project.id || run.ticket !== id) continue;
      // Under way, or ended and not yet told: the ready label is not a new request.
      if (run.finishedAt === null || !(await engine.store.events(run.runId)).some((e) => e.type === "ticket.reported")) return;
    }
    // A list can lag behind a label that was just removed; the ticket itself does not.
    const found = await tracker.source.get(id);
    if (!found?.open || !found.ticket.labels.includes(tracker.label)) return;

    const branch = branchName(found.ticket);
    const earlier = await tracker.forge.findChangeRequest(branch);
    if (earlier) {
      // Another run of it would be refused at delivery, after its model calls were spent.
      await tracker.source.comment(id, `Not started: branch \`${branch}\` already has a pull request: ${earlier.url}`, branch);
      await tracker.source.setLabels(id, { add: [LABELS.review], remove: [tracker.label] });
      return;
    }
    await tracker.forge.mirror(resolve(root, project.repo));
    const runId = await engine.createRun({ loaded, root, project: project.id, ticket: found.ticket });
    scheduler.submit(runId);
    await this.#markRunning(id, found.ticket.labels, tracker);
  }
}

/** The comment a run's end leaves on its ticket. Errors of the engine stay here: they can hold this computer's paths. */
export function endText(run: RunRow, events: Event[]): string {
  const finished = events.findLast((e) => e.type === "run.finished")!.payload;
  const steps = history(events);
  const delivery = events.findLast((e) => e.type === "step.finished" && e.payload.kind === "deliver" && e.payload.status === "succeeded");
  const stopped = finished.stopped?.output as { failures?: string[]; blocking?: string[]; question?: string } | undefined;
  const lines =
    run.state === "delivered" ? [`Foundry opened a pull request: ${(delivery?.payload.output as { url: string } | undefined)?.url ?? "none"}`]
    : run.state === "cancelled" ? ["Foundry cancelled this run. Nothing was delivered."]
    : run.state === "needs_person" ? [
      "Foundry stopped and needs a person. Nothing was delivered.",
      "",
      ...(stopped?.question ? [`- Question: ${stopped.question}`] : []),
      ...(stopped?.failures?.length ? [`- Failing gates: ${stopped.failures.join(", ")}`] : []),
      ...(stopped?.blocking ?? []).map((b) => `- Blocking: ${b}`),
    ]
    : ["Foundry's run failed. Nothing was delivered."];
  return [
    ...lines,
    "",
    "<details><summary>For agents</summary>",
    "",
    `Run: ${run.runId}`,
    `State: ${run.state}`,
    `Workflow: ${run.workflow}`,
    "",
    ...steps.map((s) => `- ${s.step}: ${s.status}`),
    "",
    "</details>",
    "",
  ].join("\n");
}
