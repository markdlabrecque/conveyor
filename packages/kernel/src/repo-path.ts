import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * A file in a factory folder that was filled from another place: it holds the folder that relative paths were resolved
 * against before the fill, so they keep naming the same files on disk. The loader and folder ids skip dot files.
 */
export const RELATIVE_TO = ".relative-to";

const relativeBase = (root: string): string => {
  try {
    return readFileSync(join(root, RELATIVE_TO), "utf8").trim() || root;
  } catch {
    return root;
  }
};

/**
 * Where a project's `repo` (or a local forge's path) is on disk. A path under `./.conveyor/mirrors/` or `./.foundry/mirrors/` names the
 * mirrors in the data folder, wherever that is: it is how a project file says "the copy Conveyor keeps",
 * and it leaves a checkout that is not the data folder alone. Any other path is relative to the factory, or to the
 * folder its RELATIVE_TO file names.
 */
export function repoPath(root: string, dataDir: string, repo: string): string {
  const kept = /^(?:\.\/)?\.(?:conveyor|foundry)\/(mirrors(?:\/.*)?)$/.exec(repo);
  return kept ? join(dataDir, kept[1]!) : resolve(relativeBase(root), repo);
}
