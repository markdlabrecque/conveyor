// The journal is append-only. Every other table is rebuilt from its events.
// The interface is asynchronous so that a server database can replace SQLite.
import type { Json, RunState } from "./types.ts";

export type EventType =
  | "run.manifest" | "run.started" | "run.resumed" | "run.waiting" | "run.cancel_requested" | "run.finished"
  /** A usage limit or an unreachable model stopped it; payload: resumeAt, step, reason. */
  | "run.parked"
  /** The run starts from a newer commit of its target branch than the one it was made with; payload: baseCommit. */
  | "run.based"
  /** A finished run goes on from a checkpoint; payload: keep (finished steps reused), from, reason. Nothing before it changes. */
  | "run.retried"
  /**
   * The diagnoser's explanation of a stop no written rule knows, written once per end just before run.finished;
   * payload: what, fix (lines), model, usage. Its usage counts in the run's totals (RunRow.outsideSteps) and in spent(),
   * but it is no step. Code that does not know it ignores it.
   */
  | "run.diagnosed"
  /** The scheduler holds a queued run back; payload: reason, capUsd, spentUsd. */
  | "run.held"
  /** The run's ticket id was renamed by `convey tickets migrate`; payload: ticket, legacy (the old id, or null when undone). */
  | "run.renamed"
  | "step.started" | "step.finished" | "step.interrupted"
  | "stage.started" | "stage.finished"
  | "gate.opened" | "gate.answered" | "gate.expired"
  /** The run's end has been told to the tracker its ticket came from. */
  | "ticket.reported"
  /** A plan's question was posted on the ticket it came from, for this gate. */
  | "ticket.asked"
  | "ticket.refused"
  /** A plan that Conveyor went ahead with by itself was posted on its ticket, once per gate; payload: visit. */
  | "ticket.told"
  /** What a project's no-plan-review label came to for this plan: given, or kept from having effect, with the reason. */
  | "ticket.fast"
  /** A command in a ticket comment was read: applied, or set aside with the reason. */
  | "ticket.command"
  /** A comment that answered nothing was replied to with how to answer. */
  | "ticket.helped"
  | "ticket.settled"
  /** A run that has not started was told on its ticket to wait for these tickets; payload: waitsFor (ticket ids, sorted). */
  | "ticket.waits"
  /** The ticket of a stopped run was found closed, and any stage label of the run's taken off it, once per end. */
  | "ticket.closed"
  /** A failed check or a conflict of the delivered change request was told to the ticket, once. */
  | "change.reported"
  /** The change request's commits by people, seen while it was open. */
  | "change.observed"
  /** The change request was merged or closed: whether people added commits, and the revisions used. */
  | "change.outcome"
  /** A ticket waits for another, of any project; payload: blocked {project, ticket}, blocker {project, ticket}, via (cli or mcp). */
  | "link.added"
  /** The link was taken off; payload: blocked, blocker. */
  | "link.removed"
  /** The blocker was merged or closed, so the link no longer holds; payload: blocked, blocker, how (merged or closed). */
  | "link.done";

/** The reserved run id the `link.*` events are appended under. No run row has it. */
export const LINKS_RUN = "links";

export interface NewEvent {
  type: EventType;
  step?: string;
  attempt?: number;
  payload?: { [key: string]: unknown };
}

export interface Event {
  runId: string;
  seq: number;
  at: number;
  type: EventType;
  step: string | null;
  attempt: number | null;
  payload: { [key: string]: any };
}

export interface RunRow {
  runId: string;
  project: string;
  workflow: string;
  definitions: string | null;
  ticket: string;
  priority: number;
  state: RunState;
  reason: string | null;
  createdAt: number;
  finishedAt: number | null;
  /** When a parked run goes on. */
  resumeAt?: number | null;
  /** The id the ticket had before `convey tickets migrate`, such as GH-85; it still finds the run. */
  legacyTicket?: string | null;
  /** Model calls that are no step, such as the run.diagnosed explanation, added up; they count in the run's totals. */
  outsideSteps?: { inputTokens: number; outputTokens: number; costUsd: number };
}

/** One row per step execution (a visit); retries of it share the row. */
export interface StepRow {
  runId: string;
  step: string;
  visit: number;
  kind: string;
  model: string | null;
  attempts: number;
  status: "running" | "succeeded" | "failed" | "error" | "waiting";
  startedAt: number;
  finishedAt: number | null;
  loop: string | null;
  round: number;
  /** A gate that records the baseline judges nothing. */
  baseline: boolean;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  turns: number;
  output: Json;
}

export interface GateRow {
  runId: string;
  step: string;
  visit: number;
  question: string;
  choices: string[];
  openedAt: number;
  expiresAt: number;
  answeredAt: number | null;
  choice: string | null;
}

export interface JournalStore {
  append(runId: string, event: NewEvent): Promise<Event>;
  events(runId: string): Promise<Event[]>;
  cancelRequested(runId: string): Promise<boolean>;
  /** List-price dollars the agent steps finished with since this time, and the run.diagnosed calls, over every run. */
  spent(since: number): Promise<number>;
  /** Whether the model could not be reached by an unfinished run's step, and no agent step has had an answer since. */
  outage(): Promise<boolean>;
  runs(): Promise<RunRow[]>;
  run(runId: string): Promise<RunRow | null>;
  steps(runId?: string): Promise<StepRow[]>;
  gates(runId?: string): Promise<GateRow[]>;
  /** Makes this process the run's one writer. Null when another live process is. */
  claim(runId: string): Promise<(() => Promise<void>) | null>;
  rebuild(): Promise<void>;
  close(): Promise<void>;
}
