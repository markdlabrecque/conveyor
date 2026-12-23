// Temporary folders that do not outlast the process that made them. Each process keeps its folders inside one of its
// own, named after it. The process removes that folder when it ends. One that was killed cannot, so the next process to
// make a folder, or to end after making one, removes it.
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alive, processStart } from "./process.ts";

const OWNED = /^(?:conveyor|foundry)-tmp-(\d+)-(\d+|none)-[A-Za-z0-9]{6}$/;
let root: string | undefined;

/** A new, empty folder. Remove it when done with it; what is left goes when this process ends. */
export function tempFolder(name: string): string {
  if (!root) {
    process.on("exit", () => {
      if (root) remove(root);
      sweepTemp();
    });
    sweepTemp();
  }
  // A process that runs for weeks can outlast its folder: some systems clear old ones.
  if (!root || !existsSync(root)) root = mkdtempSync(join(tmpdir(), `conveyor-tmp-${process.pid}-${processStart(process.pid) ?? "none"}-`));
  return mkdtempSync(join(root, `${name}-`));
}

/** Removes the folders of processes that are gone. */
export function sweepTemp(directory = tmpdir()): void {
  for (const name of readdirSync(directory)) {
    const [, pid, start] = OWNED.exec(name) ?? [];
    if (pid && !alive(Number(pid), start === "none" ? null : start!)) remove(join(directory, name));
  }
}

function remove(path: string): void {
  try {
    // Another user's folder is not ours to remove, whatever its name.
    if (lstatSync(path).uid === (process.getuid?.() ?? 0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* gone meanwhile, or still being written: the next process tries again */ }
}
