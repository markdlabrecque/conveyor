import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Event, GateRow, JournalStore, NewEvent, RunRow, StepRow } from "./journal.ts";
import { alive, processStart } from "./process.ts";

const PROJECTIONS = `
CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, row TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS steps (run_id TEXT, step_id TEXT, visit INTEGER, row TEXT NOT NULL, PRIMARY KEY (run_id, step_id, visit));
CREATE TABLE IF NOT EXISTS gates (run_id TEXT, step_id TEXT, visit INTEGER, row TEXT NOT NULL, PRIMARY KEY (run_id, step_id, visit));
`;

export class SqliteJournal implements JournalStore {
  #db: DatabaseSync;
  #now: () => number;

  /** `readOnly` opens a journal that exists, for readers: nothing is created and every append fails. */
  constructor(path: string, now: () => number = Date.now, options: { readOnly?: boolean } = {}) {
    this.#now = now;
    if (!options.readOnly) mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path, { readOnly: options.readOnly ?? false });
    this.#db.exec("PRAGMA busy_timeout = 10000");
    if (options.readOnly) return;
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL,
        step_id TEXT, attempt INTEGER, payload TEXT NOT NULL, PRIMARY KEY (run_id, seq));
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'the journal is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'the journal is append-only'); END;
      CREATE TABLE IF NOT EXISTS claims (run_id TEXT PRIMARY KEY, pid INTEGER NOT NULL, started TEXT);
      ${PROJECTIONS}`);
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  async append(runId: string, event: NewEvent): Promise<Event> {
    return this.#transaction(() => {
      const last = this.#db.prepare("SELECT max(seq) AS seq FROM events WHERE run_id = ?").get(runId) as { seq: number | null };
      const full: Event = {
        runId,
        seq: (last.seq ?? 0) + 1,
        at: this.#now(),
        type: event.type,
        step: event.step ?? null,
        attempt: event.attempt ?? null,
        payload: event.payload ?? {},
      };
      this.#db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(runId, full.seq, full.at, full.type, full.step, full.attempt, JSON.stringify(full.payload));
      this.#project(full);
      return full;
    });
  }

  #read<T>(table: "runs" | "steps" | "gates", runId?: string): T[] {
    // A reader may meet a journal its writer is still making: the tables come one by one, and no row before all of them.
    if (!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table)) return [];
    const statement = this.#db.prepare(`SELECT row FROM ${table} ${runId === undefined ? "" : "WHERE run_id = ?"} ORDER BY rowid`);
    const rows = runId === undefined ? statement.all() : statement.all(runId);
    return rows.map((r) => JSON.parse((r as { row: string }).row) as T);
  }

  #write(table: "runs" | "steps" | "gates", key: (string | number)[], row: object): void {
    const marks = [...key, ""].map(() => "?").join(", ");
    const columns = table === "runs" ? "run_id" : "run_id, step_id, visit";
    this.#db.prepare(`INSERT INTO ${table} VALUES (${marks}) ON CONFLICT (${columns}) DO UPDATE SET row = excluded.row`)
      .run(...key, JSON.stringify(row));
  }

  #project(event: Event): void {
    const { runId, type, at, payload, step } = event;
    if (type === "run.manifest") {
      const manifest = payload.manifest;
      return this.#write("runs", [runId], {
        runId, project: manifest.project, workflow: manifest.workflow, definitions: manifest.definitions.commit,
        ticket: manifest.ticket.id, priority: manifest.ticket.priority, state: "queued", reason: null, createdAt: at, finishedAt: null,
      } satisfies RunRow);
    }
    const run = this.#read<RunRow>("runs", runId)[0];
    if (!run) return;
    const stepRow = () => this.#read<StepRow>("steps", runId).find((r) => r.step === step && r.visit === payload.visit);
    const gateRow = () => this.#read<GateRow>("gates", runId).find((r) => r.step === step && r.visit === payload.visit);
    const putRun = (change: Partial<RunRow>) => this.#write("runs", [runId], { ...run, ...change });
    const putStep = (row: StepRow) => this.#write("steps", [runId, row.step, row.visit], row);
    const putGate = (row: GateRow) => this.#write("gates", [runId, row.step, row.visit], row);

    switch (type) {
      case "run.started":
      case "run.resumed": return putRun({ state: "running", reason: null, resumeAt: null });
      case "run.parked": return putRun({ state: "parked", reason: payload.reason, resumeAt: payload.resumeAt });
      case "run.held": return putRun({ reason: payload.reason });
      // A finished run that goes on is a queued one again, and stays in the list where it was.
      case "run.retried": return putRun({ state: "queued", reason: null, resumeAt: null, finishedAt: null });
      case "run.renamed": return putRun({ ticket: payload.ticket, legacyTicket: payload.legacy ?? null });
      case "run.waiting": return putRun({ state: "waiting" });
      case "run.finished": return putRun({ state: payload.state, reason: payload.reason, finishedAt: at });
      case "run.diagnosed": {
        // Added up, so that a retried run diagnosed again counts both calls; no step row is written.
        const had = run.outsideSteps ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
        const usage = payload.usage ?? {};
        return putRun({ outsideSteps: {
          inputTokens: had.inputTokens + (usage.inputTokens ?? 0), outputTokens: had.outputTokens + (usage.outputTokens ?? 0),
          costUsd: had.costUsd + (usage.costUsd ?? 0),
        } });
      }
      case "step.started": {
        const known = stepRow();
        return putStep(known ? { ...known, attempts: event.attempt!, status: "running", finishedAt: null } : {
          runId, step: step!, visit: payload.visit, kind: payload.kind, model: payload.model ?? null, attempts: event.attempt!,
          status: "running", startedAt: at, finishedAt: null, loop: payload.loop?.id ?? null, round: payload.loop?.round ?? 0,
          baseline: payload.baseline === true, inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0, output: null,
        });
      }
      case "step.finished": {
        const known = stepRow();
        if (!known) return;
        const usage = payload.usage;
        return putStep({
          ...known,
          status: payload.final ? payload.status : "running",
          finishedAt: payload.final ? at : null,
          output: payload.output,
          inputTokens: known.inputTokens + (usage?.inputTokens ?? 0),
          outputTokens: known.outputTokens + (usage?.outputTokens ?? 0),
          costUsd: known.costUsd + (usage?.costUsd ?? 0),
          turns: known.turns + (usage?.turns ?? 0),
        });
      }
      case "gate.opened": {
        const known = stepRow();
        if (known) putStep({ ...known, status: "waiting" });
        return putGate({
          runId, step: step!, visit: payload.visit, question: payload.question, choices: payload.choices,
          openedAt: at, expiresAt: payload.expiresAt, answeredAt: null, choice: null,
        });
      }
      case "gate.answered":
      case "gate.expired": {
        const known = gateRow();
        if (known) putGate({ ...known, answeredAt: at, choice: payload.choice ?? null });
        return;
      }
    }
  }

  async events(runId: string): Promise<Event[]> {
    const rows = this.#db.prepare("SELECT * FROM events WHERE run_id = ? ORDER BY seq").all(runId) as any[];
    return rows.map((r) => ({
      runId: r.run_id, seq: r.seq, at: r.at, type: r.type, step: r.step_id, attempt: r.attempt, payload: JSON.parse(r.payload),
    }));
  }

  async cancelRequested(runId: string) {
    return this.#db.prepare("SELECT 1 FROM events WHERE run_id = ? AND type = 'run.cancel_requested'").get(runId) !== undefined;
  }

  async spent(since: number) {
    const row = this.#db.prepare(
      "SELECT sum(json_extract(payload, '$.usage.costUsd')) AS usd FROM events WHERE type IN ('step.finished', 'run.diagnosed') AND at >= ?",
    ).get(since) as { usd: number | null };
    return row.usd ?? 0;
  }

  async outage() {
    const rows = this.#db.prepare(`SELECT run_id, json_extract(payload, '$.errorClass') AS class FROM events
      WHERE type = 'step.finished' AND (class = 'unreachable' OR (json_extract(payload, '$.kind') = 'agent'
        AND (json_extract(payload, '$.status') <> 'error' OR class IN ('limit', 'invalid'))))
      ORDER BY rowid DESC`).iterate() as Iterable<{ run_id: string; class: string | null }>;
    for (const row of rows) {
      if (row.class !== "unreachable") return false;
      // A run that has ended, such as a cancelled one, holds nothing back.
      if (this.#read<RunRow>("runs", row.run_id)[0]?.finishedAt === null) return true;
    }
    return false;
  }

  async runs() { return this.#read<RunRow>("runs"); }
  async run(runId: string) { return this.#read<RunRow>("runs", runId)[0] ?? null; }
  async steps(runId?: string) { return this.#read<StepRow>("steps", runId); }
  async gates(runId?: string) { return this.#read<GateRow>("gates", runId); }

  async claim(runId: string) {
    const taken = this.#transaction(() => {
      const owner = this.#db.prepare("SELECT pid, started FROM claims WHERE run_id = ?").get(runId) as
        { pid: number; started: string | null } | undefined;
      if (owner && alive(owner.pid, owner.started)) return false;
      this.#db.prepare("INSERT OR REPLACE INTO claims VALUES (?, ?, ?)").run(runId, process.pid, processStart(process.pid));
      return true;
    });
    if (!taken) return null;
    return async () => {
      this.#db.prepare("DELETE FROM claims WHERE run_id = ? AND pid = ?").run(runId, process.pid);
    };
  }

  async rebuild() {
    this.#transaction(() => {
      this.#db.exec("DELETE FROM runs; DELETE FROM steps; DELETE FROM gates;");
      const ids = this.#db.prepare("SELECT run_id FROM events WHERE seq = 1 ORDER BY rowid").all() as { run_id: string }[];
      for (const { run_id } of ids) {
        const rows = this.#db.prepare("SELECT * FROM events WHERE run_id = ? ORDER BY seq").all(run_id) as any[];
        for (const r of rows) {
          this.#project({ runId: r.run_id, seq: r.seq, at: r.at, type: r.type, step: r.step_id, attempt: r.attempt, payload: JSON.parse(r.payload) });
        }
      }
    });
  }

  /** A consistent copy of the whole journal, made while it is in use. Fails if the file exists. */
  async backup(path: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    this.#db.prepare("VACUUM INTO ?").run(path);
  }

  async close() { this.#db.close(); }
}
