// What the Event Log draws for each run: its ticket's title, where its time went, and its cost.
// A finished run's are kept, so that the page's frequent reads only read unfinished runs again.
import { diagnose, runTotal, standing, type Diagnosis, type Event, type Manifest, type RunRow, type SqliteJournal } from "@conveyor/kernel";

export interface Span { kind: "work" | "wait" | "idle"; from: number; to: number }

const OPENS: { [type: string]: Span["kind"] } = {
  "run.started": "work", "run.resumed": "work", "run.waiting": "wait",
  "run.parked": "idle", "run.finished": "idle", "run.retried": "idle",
};

/** A run's time from its creation to its end, or to `now`: spans that touch, none empty, no two neighbours of one kind. */
export function spans(run: Pick<RunRow, "createdAt" | "finishedAt">, events: Pick<Event, "type" | "at">[], now: number): Span[] {
  const end = run.finishedAt ?? now;
  const out: Span[] = [];
  let kind: Span["kind"] = "idle";
  let from = run.createdAt;
  const close = (at: number) => {
    if (at <= from) return;
    const last = out.at(-1);
    if (last?.kind === kind) last.to = at;
    else out.push({ kind, from, to: at });
    from = at;
  };
  for (const event of events) {
    // An answer only ends waiting: an answered run may then stay queued, which is not waiting for a person.
    const next: Span["kind"] | undefined = event.type === "gate.answered" || event.type === "gate.expired" ? (kind === "wait" ? "idle" : undefined) : OPENS[event.type];
    if (next === undefined || next === kind) continue;
    close(Math.min(end, Math.max(run.createdAt, event.at)));
    kind = next;
  }
  close(end);
  return out;
}

interface Kept { finishedAt: number; title: string | null; spans: Span[]; costUsd: number; diagnosis: Diagnosis | null }
/** Each finished run's title, spans and cost, by run id; a retried run finishes again at another time and is read again. */
export const eventsCache = () => new Map<string, Kept>();

type Journal = Pick<SqliteJournal, "runs" | "events" | "steps">;

/**
 * Every run, newest first, with the step an unfinished one is at, its ticket's title, its spans and, once finished, its cost;
 * a failed or needs-person run also has its diagnosis, as its ticket comment says it.
 */
export async function runList(store: Journal, cache: Map<string, Kept>, now: number) {
  return Promise.all((await store.runs()).reverse().map(async (run) => {
    const kept = cache.get(run.runId);
    if (run.finishedAt !== null && kept?.finishedAt === run.finishedAt) {
      return { ...run, current: null, title: kept.title, spans: kept.spans, costUsd: kept.costUsd, diagnosis: kept.diagnosis };
    }
    const events = await store.events(run.runId);
    const manifest: Manifest | undefined = events[0]?.payload.manifest;
    const title = manifest?.ticket?.title ?? null;
    const timed = spans(run, events, now);
    if (run.finishedAt === null) return { ...run, current: standing(events).current?.step ?? null, title, spans: timed, costUsd: null, diagnosis: null };
    // With the model calls that are no step, such as the diagnosis.
    const costUsd = runTotal(run, await store.steps(run.runId), "costUsd");
    const diagnosis = run.state === "failed" || run.state === "needs_person" ? diagnose(events) : null;
    cache.set(run.runId, { finishedAt: run.finishedAt, title, spans: timed, costUsd, diagnosis });
    return { ...run, current: null, title, spans: timed, costUsd, diagnosis };
  }));
}
