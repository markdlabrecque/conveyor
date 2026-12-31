// What a person asks of a service that runs unattended: when each project was
// last polled, what failed, how much is queued and how much disk it uses.
import { readFileSync, readdirSync, lstatSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JournalStore } from "./journal.ts";
import { shortVersion } from "./load.ts";

export interface PollHealth {
  project: string;
  lastPollAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  /** The project is marked paused: it is not polled and is no error. */
  paused?: boolean;
  /** Polls that failed one after another. */
  failures: number;
  /** When the next poll is due; later than one interval while it backs off. */
  nextPollAt: number | null;
  /** Errors on single tickets in the last poll, which leave the project itself healthy. */
  tickets?: { ticket: string; error: string }[];
}

/** What the service knows of its GitLab token's life. It never holds the token. */
export interface TokenHealth {
  /** `YYYY-MM-DD`, or null when the token does not expire or was not read. */
  expiresAt: string | null;
  checkedAt: number;
  /** Why the expiry could not be read, or why the last renewal failed. */
  error?: string;
  /** What the last renewal did, such as `renewed`. */
  renewal?: string;
}

/** Days before expiry from which status warns, and from which the service renews by itself. */
export const TOKEN_WARN_DAYS = 14;
export const TOKEN_RENEW_DAYS = 10;

/** Calendar days (UTC) from today to the expiry day; 0 on the day itself, negative once it has passed. */
export function daysLeft(expiresAt: string, now: number): number {
  return Math.round((Date.parse(`${expiresAt}T00:00:00Z`) - Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`)) / 86_400_000);
}

export function tokenLine(token: TokenHealth, now: number): string {
  const parts: string[] = [];
  if (token.expiresAt) {
    const days = daysLeft(token.expiresAt, now);
    const when = days < 0 ? `expired ${token.expiresAt}` : `expires ${token.expiresAt}, in ${days} day${days === 1 ? "" : "s"}`;
    parts.push(`${days <= TOKEN_WARN_DAYS ? "WARNING: " : ""}GitLab token ${when}`);
  } else if (!token.error) {
    parts.push("GitLab token does not expire");
  }
  if (token.renewal) parts.push(`renewal: ${token.renewal}`);
  if (token.error) parts.push(`GitLab token: ${token.error}`);
  return parts.join("; ");
}

export interface HealthFile {
  pid: number;
  writtenAt: number;
  polls: PollHealth[];
  diskBytes: number | null;
  gitlabToken?: TokenHealth;
  /** Set while the plain factory folder does not validate: what is wrong, and the saved version used instead. */
  factory?: { errors: string[]; using: string | null; at: number };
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
    if (p.paused) {
      parts.push(`${p.project}: paused`);
      continue;
    }
    const ago = p.lastPollAt === null ? "not yet polled" : `polled ${Math.round((now - p.lastPollAt) / 1000)}s ago`;
    // A project that is not polled at all has no failures to count.
    if (p.lastError && !p.failures) parts.push(`${p.project}: ${p.lastError}`);
    else parts.push(p.lastError ? `${p.project}: ${ago}, failing ×${p.failures}: ${p.lastError}` : `${p.project}: ${ago}`);
    for (const t of p.tickets ?? []) parts.push(`${p.project} ${t.ticket}: ${t.error}`);
  }
  if (health?.gitlabToken) parts.push(tokenLine(health.gitlabToken, now));
  const factory = health?.factory;
  if (factory) {
    const more = factory.errors.length > 1 ? ` (+${factory.errors.length - 1} more)` : "";
    parts.push(`factory folder does not validate; using the last good version ${factory.using ? shortVersion(factory.using) : "(none)"}: ${factory.errors[0] ?? "unknown error"}${more}`);
  }
  return parts.join("; ");
}
