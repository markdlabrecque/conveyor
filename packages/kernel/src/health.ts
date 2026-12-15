// What a person asks of a service that runs unattended: when each project was
// last polled, what failed, how much is queued and how much disk it uses.
import { readFileSync, readdirSync, lstatSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JournalStore } from "./journal.ts";

export interface PollHealth {
  project: string;
  lastPollAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  /** Polls that failed one after another. */
  failures: number;
  /** When the next poll is due; later than one interval while it backs off. */
  nextPollAt: number | null;
  /** Errors on single tickets in the last poll, which leave the project itself healthy. */
  tickets?: { ticket: string; error: string }[];
}

export interface HealthFile {
  pid: number;
  writtenAt: number;
  polls: PollHealth[];
  diskBytes: number | null;
}

export interface Queue {
  queued: number;
  running: number;
  waiting: number;
}

export const healthPath = (dataDir: string) => join(dataDir, "health.json");

export function writeHealth(dataDir: string, health: HealthFile): void {
  const path = healthPath(dataDir);
  writeFileSync(`${path}.tmp`, JSON.stringify(health));
  renameSync(`${path}.tmp`, path);
}

export function readHealth(dataDir: string): HealthFile | null {
  try {
    return JSON.parse(readFileSync(healthPath(dataDir), "utf8")) as HealthFile;
  } catch {
    return null;
  }
}

/** The delay before the next poll after `failures` in a row: the interval, doubled with each further failure, to a limit. */
export function backoff(failures: number, intervalMs: number, limitMs = 30 * 60_000): number {
  return failures <= 1 ? intervalMs : Math.min(limitMs, intervalMs * 2 ** (failures - 1));
}

/** Failures in a row from which a project is no longer asked at every tick. */
export const BACKOFF_FROM = 2;

export async function queue(store: JournalStore): Promise<Queue> {
  const count = { queued: 0, running: 0, waiting: 0 };
  for (const run of await store.runs()) {
    if (run.finishedAt === null && run.state in count) count[run.state as keyof Queue]++;
  }
  return count;
}

/** Bytes under a folder, links not followed. */
export function diskUsed(dir: string): number {
  let total = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    try {
      const path = join(dir, name);
      const stat = lstatSync(path);
      total += stat.isDirectory() ? diskUsed(path) : stat.size;
    } catch {
      // Removed while it was counted.
    }
  }
  return total;
}

export const formatBytes = (bytes: number) =>
  bytes < 1024 ** 2 ? `${Math.round(bytes / 1024)} KiB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB` : `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/** One line for a person: `3 queued, 1 running; disk 1.2 GiB; mine: ok 12s ago`. */
export function healthLine(queued: Queue, health: HealthFile | null, now: number): string {
  const parts = [`${queued.queued} queued, ${queued.running} running, ${queued.waiting} waiting`];
  if (health?.diskBytes != null) parts.push(`disk ${formatBytes(health.diskBytes)}`);
  for (const p of health?.polls ?? []) {
    const ago = p.lastPollAt === null ? "not yet polled" : `polled ${Math.round((now - p.lastPollAt) / 1000)}s ago`;
    // A project that is not polled at all has no failures to count.
    if (p.lastError && !p.failures) parts.push(`${p.project}: ${p.lastError}`);
    else parts.push(p.lastError ? `${p.project}: ${ago}, failing ×${p.failures}: ${p.lastError}` : `${p.project}: ${ago}`);
    for (const t of p.tickets ?? []) parts.push(`${p.project} ${t.ticket}: ${t.error}`);
  }
  return parts.join("; ");
}
