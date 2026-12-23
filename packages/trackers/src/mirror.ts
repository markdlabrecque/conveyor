// The bare copy of a hosted repository that runs take their base commit from.
// The poll and `convey project check` make it, and bring it up to date, the same way.
import { mkdir, stat } from "node:fs/promises";
import { bothNames, git } from "@conveyor/kernel";

export interface MirrorSource {
  repository: string;
  remote: string;
  /** git with the tracker's token and nothing of this computer's git setup. */
  git(cwd: string, ...args: string[]): Promise<string>;
  defaultBranch(): Promise<string>;
}

/**
 * Why `dir` cannot be brought up to date as the copy of `repository`, or null. The fetch overwrites and removes
 * branches, so only a copy Conveyor made is touched. Null too when there is nothing at `dir` yet.
 */
export async function foreignCopy(dir: string, repository: string): Promise<string | null> {
  if (!(await stat(dir).catch(() => null))) return null;
  for (const mark of bothNames("conveyor.mirror")) {
    const made = await git(dir, "config", "--local", "--get", mark).catch(() => "");
    if (made.trim() === repository) return null;
  }
  return `${dir} is not Conveyor's copy of ${repository}. Move it away: Conveyor makes its own there`;
}

const updating = new Map<string, Promise<unknown>>();

/**
 * Makes `dir` a bare copy of the repository's branches, or brings it up to date. One at a time for a folder: the poll
 * and a run that starts would otherwise take each other's ref locks.
 */
export function updateMirror(dir: string, source: MirrorSource): Promise<void> {
  const next = (updating.get(dir) ?? Promise.resolve()).catch(() => {}).then(() => fetchInto(dir, source));
  updating.set(dir, next);
  return next;
}

async function fetchInto(dir: string, source: MirrorSource): Promise<void> {
  const foreign = await foreignCopy(dir, source.repository);
  if (foreign) throw new Error(foreign);
  // Asked first, so that a repository the token cannot reach leaves no empty copy behind.
  const branch = await source.defaultBranch();
  if (!(await stat(dir).catch(() => null))) {
    await mkdir(dir, { recursive: true });
    await source.git(dir, "init", "--quiet", "--bare");
    await source.git(dir, "config", "conveyor.mirror", source.repository);
  }
  await source.git(dir, "fetch", "--quiet", "--prune", "--no-tags", source.remote, "+refs/heads/*:refs/heads/*");
  await source.git(dir, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
}
