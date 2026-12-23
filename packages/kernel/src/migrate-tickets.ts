// `foundry tickets migrate`: runs made before each project had its own ticket prefix keep
// GH-n or GL-n. A `run.renamed` event gives such a run its project's prefix and keeps the
// old id as an alias, so nothing in the journal is rewritten and a rollback is one more event.
import { byEitherName } from "./names.ts";
import type { JournalStore, RunRow } from "./journal.ts";
import { LEGACY_PREFIXES, ticketPrefixOf } from "./ticket-prefix.ts";
import type { Project } from "./types.ts";

const LEGACY = new RegExp(`^(${Object.values(LEGACY_PREFIXES).join("|")})-([1-9]\\d*)$`);

export interface TicketMigration {
  changes: { runId: string; project: string; from: string; to: string }[];
  /** Per project still defined: runs to rename (and the old prefixes they have), and runs already done. */
  projects: { [project: string]: { prefix: string; renamed: number; from: string[]; done: number } };
  /** Runs of projects no longer defined, left as they are. */
  gone: { [project: string]: number };
  /** The plan as `foundry tickets migrate` prints it, a line per project. */
  lines: string[];
}

type Projects = { readonly [id: string]: Pick<Project, "id" | "ticketPrefix"> };

/** Whether a run is the one of this ticket id, by its id now or the one it had before the migration. */
export const ticketMatches = (run: Pick<RunRow, "ticket" | "legacyTicket">, id: string): boolean => {
  const wanted = id.toLowerCase();
  return run.ticket.toLowerCase() === wanted || (!!run.legacyTicket && run.legacyTicket.toLowerCase() === wanted);
};

/** What a migration (or its rollback) would change. The new id goes by the run's project, never by the old prefix alone. */
export function planTicketMigration(runs: RunRow[], projects: Projects, rollback = false): TicketMigration {
  const plan: TicketMigration = { changes: [], projects: {}, gone: {}, lines: [] };
  for (const run of runs) {
    const project = byEitherName(projects, run.project);
    if (!project) {
      plan.gone[run.project] = (plan.gone[run.project] ?? 0) + 1;
      continue;
    }
    const prefix = ticketPrefixOf(project);
    const counts = (plan.projects[run.project] ??= { prefix, renamed: 0, from: [], done: 0 });
    const legacy = LEGACY.exec(run.ticket);
    let to: string | null = null;
    if (rollback) to = run.legacyTicket ?? null;
    else if (!run.legacyTicket && legacy) to = `${prefix}-${legacy[2]}`;
    if (to === null) {
      counts.done++;
      continue;
    }
    counts.renamed++;
    const old = rollback ? run.ticket.split("-")[0]! : legacy![1]!;
    if (!counts.from.includes(old)) counts.from.push(old);
    plan.changes.push({ runId: run.runId, project: run.project, from: run.ticket, to });
  }
  const runCount = (n: number) => `${n} run${n === 1 ? "" : "s"}`;
  for (const [id, { prefix, renamed, from, done }] of Object.entries(plan.projects)) {
    const change = rollback ? `${from.map((p) => `${p}-n`).join("/")} -> their old ids` : `${from.map((p) => `${p}-n`).join("/")} -> ${prefix}-n`;
    plan.lines.push(`${id}: ${renamed ? `${runCount(renamed)} ${change}` : "0 runs to change"}${done ? `, ${runCount(done)} already done` : ""}`);
  }
  for (const [id, n] of Object.entries(plan.gone)) plan.lines.push(`${id}: ${runCount(n)} left as they are, project no longer exists`);
  return plan;
}

/** Plans, and with `apply` appends a `run.renamed` per change. Running it twice changes nothing the second time. */
export async function migrateTickets(store: JournalStore, projects: Projects, options: { apply?: boolean; rollback?: boolean } = {}): Promise<TicketMigration> {
  const rollback = options.rollback === true;
  const plan = planTicketMigration(await store.runs(), projects, rollback);
  if (!options.apply) return plan;
  for (const change of plan.changes) {
    await store.append(change.runId, { type: "run.renamed", payload: { ticket: change.to, legacy: rollback ? null : change.from } });
  }
  return plan;
}
