// One process polls a factory. The lock is a file made whole and then linked
// into place, so a second process sees either nothing or the holder's words.
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  constructor(holder: Holder) {
    super(
      `another foundry process is already serving this factory: pid ${holder.pid}, since ${new Date(holder.since).toISOString()}, `
      + `data in ${holder.data}. Stop it first (for the service: foundry service uninstall, or systemctl --user stop).`,
    );
    this.holder = holder;
  }
}

/** Where the lock of a factory lives: by the factory's real path, so two names for it share one lock. */
export function lockPath(factory: string, directory = process.env.XDG_RUNTIME_DIR || join(tmpdir(), `foundry-${process.getuid?.() ?? 0}`)): string {
  const real = realpathSync(factory);
  return join(directory, "foundry", `${createHash("sha256").update(real).digest("hex").slice(0, 16)}.lock`);
}

export function readHolder(path: string): Holder | null {
  try {
    const holder = JSON.parse(readFileSync(path, "utf8")) as Holder;
    return alive(holder.pid, holder.start) ? holder : null;
  } catch {
    return null;
  }
}

/** Takes the lock, or throws LockHeld naming the live holder. The returned function releases it. */
export function acquire(path: string, factory: string, data: string): () => void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const me: Holder = { pid: process.pid, start: processStart(process.pid), since: Date.now(), factory: realpathSync(factory), data };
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
        if (holder) throw new LockHeld(holder);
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
