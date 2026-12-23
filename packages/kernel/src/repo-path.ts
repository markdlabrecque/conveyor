import { join, resolve } from "node:path";

/**
 * Where a project's `repo` (or a local forge's path) is on disk. A path under `./.foundry/mirrors/` or `./.conveyor/mirrors/` names the
 * mirrors in the data folder, wherever that is: it is how a project file says "the copy Foundry keeps",
 * and it leaves a checkout that is not the data folder alone. Any other path is relative to the factory.
 */
export function repoPath(root: string, dataDir: string, repo: string): string {
  const kept = /^(?:\.\/)?\.(?:foundry|conveyor)\/(mirrors(?:\/.*)?)$/.exec(repo);
  return kept ? join(dataDir, kept[1]!) : resolve(root, repo);
}
