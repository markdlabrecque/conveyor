// One process polls a factory. The lock is a file made whole and then linked
// into place, so a second process sees either nothing or the holder's words.
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { alive, processStart } from "./process.ts";

export interface Holder {
  pid: number;
  start: string | null;
  since: number;
  factory: string;
  data: string;
}

export class LockHeld extends Error {
  holder: Holder;
  constructor(holder: Holder, held: "factory" | "data folder" = "factory") {
    super(
      `another conveyor process is already serving this ${held}: pid ${holder.pid}, since ${new Date(holder.since).toISOString()}, `
      + `data in ${holder.data}. Stop it first (for the service: convey service uninstall, or systemctl --user stop).`,
    );
    this.holder = holder;
  }
}

/** Where the lock of a factory lives: by the factory's real path, so two names for it share one lock. */
export function lockPath(factory: string, directory = process.env.XDG_RUNTIME_DIR || join(tmpdir(), `conveyor-${process.getuid?.() ?? 0}`)): string {
  const real = realpathSync(factory);
  return join(directory, "conveyor", `${createHash("sha256").update(real).digest("hex").slice(0, 16)}.lock`);
}

export function readHolder(path: string): Holder | null {
  try {
    const holder = JSON.parse(readFileSync(path, "utf8")) as Holder;
    return alive(holder.pid, holder.start) ? holder : null;
  } catch {
    return null;
  }
}

/** The same factory's lock as a version under the other product name writes it. */
function renamedLock(path: string): string {
  const directory = dirname(dirname(path));
  const fallback = basename(directory).replace(/^conveyor-(?=\d+$)/, "foundry-");
  return join(dirname(directory), fallback, "foundry", basename(path));
}

/** The live holder of a factory's lock, under either product name. */
export const factoryHolder = (factory: string): Holder | null => readHolder(lockPath(factory)) ?? readHolder(renamedLock(lockPath(factory)));

/**
 * Takes the factory's lock and the data folder's, or throws LockHeld naming the live holder. The data folder's
 * lock is for two installs under different names, whose factories differ and whose journal would be one.
 * The returned function releases both.
 */
export function acquire(path: string, factory: string, data: string): () => void {
  const other = readHolder(renamedLock(path));
  if (other) throw new LockHeld(other);
  const me: Holder = { pid: process.pid, start: processStart(process.pid), since: Date.now(), factory: realpathSync(factory), data };
  const releaseFactory = take(path, me, "factory");
  try {
    mkdirSync(data, { recursive: true });
    const releaseData = take(join(data, "serve.lock"), me, "data folder");
    return () => {
      releaseData();
      releaseFactory();
    };
  } catch (error) {
    releaseFactory();
    throw error;
  }
}

/** Takes only a factory's lock, for a second name of what this process serves; the returned function releases it. */
export function holdFactory(path: string, factory: string, data: string): () => void {
  const other = readHolder(renamedLock(path));
  if (other) throw new LockHeld(other);
  return take(path, { pid: process.pid, start: processStart(process.pid), since: Date.now(), factory: realpathSync(factory), data }, "factory");
}

function take(path: string, me: Holder, held: "factory" | "data folder"): () => void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const mine = `${path}.${process.pid}`;
  writeFileSync(mine, JSON.stringify(me), { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        linkSync(mine, path);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const holder = readHolder(path);
        if (holder) throw new LockHeld(holder, held);
        // The holder is gone (a crash or a kill): its lock is stale. Another process may take it first.
        if (attempt > 5) throw new Error(`could not take the lock ${path}`);
        try { unlinkSync(path); } catch { /* taken meanwhile */ }
      }
    }
  } finally {
    unlinkSync(mine);
  }
  return () => {
    // Only a lock that is still ours.
    const holder = readHolder(path);
    if (holder?.pid === process.pid && holder.since === me.since) try { unlinkSync(path); } catch { /* gone */ }
  };
}
