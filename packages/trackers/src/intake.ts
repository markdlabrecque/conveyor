// Takes labelled tickets from a tracker into runs, and tells the tracker how
// each run ended. Every tick reconciles the runs under way first, then reports
// ended ones, then starts new ones. What has been told is in the journal, so a
// restarted process neither starts nor tells anything twice.
import { resolve } from "node:path";
import {
  BACKOFF_FROM, backoff, hashOf, history, loadDefinitions, type Engine, type Event, type Forge, type GateRow, type PollHealth, type Project, type RunRow,
  type Scheduler, type TicketSource,
} from "@foundry/kernel";
import { readCommands, type Given } from "./commands.ts";
import { branchName } from "./deliver.ts";

export interface Tracker {
  source: TicketSource;
  forge: Forge & { mirror(dir: string): Promise<void> };
  /** The label that asks for a run. */
  label: string;
}

export const LABELS = { running: "foundry:running", review: "foundry:review", needsPerson: "foundry:needs-person", approval: "foundry:approval" };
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
  /** Called after each project's poll, with every project's health so far. */
  onHealth?: (health: PollHealth[]) => void;
  warn?: (message: string) => void;
}

export class Intake {
  #options: IntakeOptions;
  #warn: (message: string) => void;
  #timer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> = Promise.resolve();
  #stopped = false;
  /** Tracker ids of approvers' logins, asked again each tick so that a renamed or removed login is noticed. */
  #ids = new Map<string, string>();
  #health = new Map<string, PollHealth>();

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

  async tick(): Promise<void> {
    const loaded = await loadDefinitions(this.#options.root);
    this.#ids = new Map();
    const interval = this.#options.intervalMs ?? 30_000;
    for (const project of Object.values(loaded.definitions.projects)) {
      const tracker = this.#options.tracker(project);
      if (!tracker) continue;
      const health = this.#health.get(project.id) ?? { project: project.id, lastPollAt: null, lastOkAt: null, lastError: null, failures: 0, nextPollAt: null };
      this.#health.set(project.id, health);
      // A project that keeps failing is asked less often, and the failure stays in view.
      if (health.failures >= BACKOFF_FROM && health.nextPollAt !== null && Date.now() < health.nextPollAt) continue;
      health.lastPollAt = Date.now();
      try {
        await this.#project(project, tracker, loaded);
        health.lastOkAt = Date.now();
        health.lastError = null;
        health.failures = 0;
      } catch (error) {
        health.lastError = (error as Error).message;
        health.failures++;
        this.#warn(`project "${project.id}": ${health.lastError} (failed ${health.failures} in a row; next try in ${Math.round(backoff(health.failures, interval) / 1000)}s)`);
      }
      // A healthy project is polled at every tick; only a failing one waits.
      health.nextPollAt = health.failures ? Date.now() + backoff(health.failures, interval) : null;
      this.#options.onHealth?.(this.health());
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
    await each((await runs()).filter((r) => r.finishedAt === null), (run: RunRow) => this.#commands(run, project, tracker));
    await each((await runs()).filter((r) => r.finishedAt === null), (run: RunRow) => this.#reconcile(run, project, tracker));
    await each((await runs()).filter((r) => r.finishedAt !== null), (run: RunRow) => this.#report(run, tracker));
    await each(await tracker.source.listReady(tracker.label), (id: string) => this.#take(id, project, tracker, loaded));
  }

  /** A run whose ticket was closed, or lost every label of Foundry's, is cancelled. */
  async #reconcile(run: RunRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine, scheduler } = this.#options;
    const found = await tracker.source.get(run.ticket);
    const labels = found?.ticket.labels ?? [];
    if (!found?.open || ![tracker.label, LABELS.running, LABELS.approval].some((l) => labels.includes(l))) {
      await engine.cancel(run.runId);
      return;
    }
    const gate = (await engine.store.gates(run.runId)).find((g) => g.answeredAt === null);
    if (gate) {
      await this.#ask(run, gate, project, tracker);
      await this.#markWaiting(run.ticket, labels, tracker);
    } else await this.#markRunning(run.ticket, labels, tracker);
    scheduler.submit(run.runId);
  }

  /** Posts a waiting gate's question on the ticket, once. */
  async #ask(run: RunRow, gate: GateRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine } = this.#options;
    const events = await engine.store.events(run.runId);
    if (events.some((e) => e.type === "ticket.asked" && e.step === gate.step && e.payload.visit === gate.visit)) return;
    const commands = !!project.approvers?.length && !!tracker.source.comments;
    // The comment's key is the gate's, so that a restart before the journal heard of it posts nothing twice.
    await tracker.source.comment(run.ticket, askText(run, gate, commands), `${run.runId}:${gate.step}:${gate.visit}`);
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
   * Applies what approvers wrote on the ticket: /foundry approve, reject, answer and cancel. Each comment is used
   * once, the journal holding which, so a restart or a second process applies nothing twice.
   */
  async #commands(run: RunRow, project: Project, tracker: Tracker): Promise<void> {
    const { engine, scheduler } = this.#options;
    const approvers = await this.#approvers(project, tracker);
    if (!approvers.size) return;
    const events = await engine.store.events(run.runId);
    const used = new Set(events.filter((e) => e.type === "ticket.command").map((e) => String(e.payload.comment)));
    const given = readCommands(await tracker.source.comments!(run.ticket), { approvers, from: run.createdAt, used });
    if (!given.length) return;
    const note = (g: Given, outcome: "applied" | "ignored", reason?: string) =>
      engine.store.append(run.runId, {
        type: "ticket.command",
        payload: { comment: g.comment.id, author: g.comment.authorId, command: g.command.name, outcome, ...(reason && { reason }) },
      });
    let gate: GateRow | undefined = (await engine.store.gates(run.runId)).find((g) => g.answeredAt === null);
    for (const one of given) {
      const { command, comment } = one;
      if (command.name === "cancel") {
        await engine.cancel(run.runId);
        await note(one, "applied");
        return;
      }
      // Only what was written while the gate was open, and before it ran out, answers it.
      if (!gate || comment.createdAt < Math.floor(gate.openedAt / 1000) * 1000 || comment.createdAt > gate.expiresAt || Date.now() > gate.expiresAt) continue;
      if (command.name === "approve" && command.plan !== planId(run, gate)) {
        await note(one, "ignored", "it names another plan");
        continue;
      }
      if (!gate.choices.includes(command.name)) {
        await note(one, "ignored", `the gate takes: ${gate.choices.join(", ")}`);
        continue;
      }
      const words = command.name === "reject" ? command.reason : command.name === "answer" ? command.text : "";
      try {
        await engine.answerGate(run.runId, gate.step, command.name, words);
      } catch (error) {
        const now = (await engine.store.gates(run.runId)).find((g) => g.step === gate!.step && g.visit === gate!.visit);
        // Still open: the run was busy, and the comment is read again next time.
        if (now?.answeredAt === null) throw error;
        await note(one, "ignored", "another answer came first");
        gate = undefined;
        continue;
      }
      await note(one, "applied");
      gate = undefined;
      scheduler.submit(run.runId);
    }
  }

  async #markWaiting(id: string, labels: string[], tracker: Tracker): Promise<void> {
    const add = [LABELS.approval].filter((l) => !labels.includes(l));
    const remove = [tracker.label, LABELS.running, LABELS.review, LABELS.needsPerson].filter((l) => labels.includes(l));
    if (add.length || remove.length) await tracker.source.setLabels(id, { add, remove });
  }

  async #markRunning(id: string, labels: string[], tracker: Tracker): Promise<void> {
    const add = [LABELS.running].filter((l) => !labels.includes(l));
    const remove = [tracker.label, LABELS.review, LABELS.needsPerson, LABELS.approval].filter((l) => labels.includes(l));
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
        remove: [tracker.label, LABELS.running, LABELS.review, LABELS.needsPerson, LABELS.approval].filter((l) => l !== end && has(l)),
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
  const stopped = finished.stopped?.output as { failures?: string[]; blocking?: string[] } | undefined;
  const lines =
    run.state === "delivered" ? [`Foundry opened a pull request: ${(delivery?.payload.output as { url: string } | undefined)?.url ?? "none"}`]
    : run.state === "cancelled" ? ["Foundry cancelled this run. Nothing was delivered."]
    : run.state === "needs_person" ? [
      "Foundry stopped and needs a person. Nothing was delivered.",
      "",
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

/** Names the plan a gate asks about, so that an answer to an old plan cannot answer a new one. */
export const planId = (run: Pick<RunRow, "runId">, gate: Pick<GateRow, "step" | "visit" | "question">): string =>
  hashOf({ run: run.runId, step: gate.step, visit: gate.visit, question: gate.question }).slice(0, 10);

/** The comment a waiting gate leaves: a short summary for people, the rest collapsed for agents. */
export function askText(run: RunRow, gate: GateRow, commands: boolean): string {
  const lines = gate.question.split("\n");
  const question = gate.choices.includes("answer");
  const id = planId(run, gate);
  const how = !commands
    ? ["- Answer with the CLI or MCP: only approvers named in the project file can answer here, and none are."]
    : gate.choices.includes("approve")
      ? [`- Approve: \`/foundry approve ${id}\``, "- Reject, with the reason: `/foundry reject <reason>`", "- Stop: `/foundry cancel`"]
      : ["- Answer: `/foundry answer <text>`", "- Stop: `/foundry cancel`"];
  return [
    question ? "Foundry has a question." : "Foundry needs the plan approved.",
    "",
    ...lines.slice(0, 2).map((l) => l.slice(0, 300)),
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
    `CLI: \`foundry gate answer ${run.runId} ${gate.step} --choice ${gate.choices[0]}\``,
    "",
    "~~~~text",
    gate.question,
    "~~~~",
    "",
    "</details>",
    "",
  ].join("\n");
}
