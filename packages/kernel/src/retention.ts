// Removes what Conveyor made and no longer needs: the workspace and the files of
// a run that ended long ago, and Conveyor's own images that no unfinished run
// uses. The journal is never touched, nor is anything of a run that has not ended.
// Only runs/<id> and images are removed: the saved factory versions in factories/ are never touched.
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { JournalStore } from "./journal.ts";

/** A Docker image Conveyor labelled. */
export interface ImageInfo {
  id: string;
  createdAt: number;
  tags: string[];
}

export interface ImageStore {
  list(): Promise<ImageInfo[]>;
  remove(image: ImageInfo): Promise<void>;
}

export interface Retention {
  /** A run's workspace and logs go this long after it ended. */
  workspacesMs: number;
  /** The rest of its files, its artifacts, go this long after it ended. */
  artifactsMs: number;
  /** An image Conveyor built goes this long after it was made, when no unfinished run uses it. */
  imagesMs: number;
}

export interface Cleaned {
  workspaces: string[];
  artifacts: string[];
  images: string[];
}

export async function clean(options: {
  store: JournalStore;
  dataDir: string;
  retention: Retention;
  images?: ImageStore;
  now?: number;
  dryRun?: boolean;
}): Promise<Cleaned> {
  const { store, dataDir, retention, dryRun } = options;
  const now = options.now ?? Date.now();
  const done: Cleaned = { workspaces: [], artifacts: [], images: [] };
  const runs = await store.runs();
  const unfinished = runs.filter((r) => r.finishedAt === null);

  // Only folders of runs the journal knows are touched, and never one that has not ended.
  for (const run of runs) {
    if (run.finishedAt === null) continue;
    const dir = join(dataDir, "runs", run.runId);
    const entries = await readdir(dir).catch(() => [] as string[]);
    const age = now - run.finishedAt;
    if (age > retention.artifactsMs && age > retention.workspacesMs) {
      if (entries.length) {
        done.artifacts.push(run.runId);
        if (!dryRun) await rm(dir, { recursive: true, force: true });
      }
    } else if (age > retention.workspacesMs) {
      const stale = entries.filter((name) => name !== "artifacts");
      if (stale.length) {
        done.workspaces.push(run.runId);
        if (!dryRun) for (const name of stale) await rm(join(dir, name), { recursive: true, force: true });
      }
    }
  }

  if (options.images) {
    // The image an unfinished run was made with is kept, whatever its age.
    const needed = new Set<string>();
    for (const run of unfinished) {
      const image = (await store.events(run.runId))[0]?.payload.manifest?.image;
      if (typeof image === "string") needed.add(image);
    }
    for (const image of await options.images.list()) {
      if (now - image.createdAt <= retention.imagesMs || needed.has(image.id)) continue;
      done.images.push(image.tags[0] ?? image.id);
      if (!dryRun) await options.images.remove(image);
    }
  }
  return done;
}
