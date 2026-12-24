import { execFile } from "node:child_process";

const MAX_OUTPUT = 64 * 1024 * 1024;

/** How git is run: hooks off and without any repository variables inherited from the caller. */
function invocation(cwd: string, args: string[]) {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete env[name];
  return {
    args: ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Conveyor", "-c", "user.email=conveyor@localhost", "-c", "commit.gpgsign=false", ...args],
    options: { cwd, env, maxBuffer: MAX_OUTPUT },
  };
}

export function git(cwd: string, ...args: string[]): Promise<string> {
  const run = invocation(cwd, args);
  return new Promise((resolve, reject) => {
    execFile("git", run.args, run.options, (error, stdout, stderr) => (error ? reject(new Error(`git ${args.join(" ")}: ${stderr.trim() || error.message}`)) : resolve(stdout)));
  });
}

/**
 * The bytes of the blobs among `ids`, all from one git process. What it could not give (missing, damaged, not a blob,
 * or past the output limit) is left out, so that `git cat-file blob` on that id can say why.
 */
export function readBlobs(cwd: string, ids: string[]): Promise<Map<string, Buffer>> {
  const run = invocation(cwd, ["cat-file", "--batch"]);
  return new Promise((resolve) => {
    // A git that fails part way has still answered for the ids before it.
    const child = execFile("git", run.args, { ...run.options, encoding: "buffer" }, (_error, stdout) => resolve(batchBlobs(stdout)));
    // A git that ends before reading every id closes the pipe, and an unheard EPIPE would end this process.
    child.stdin!.on("error", () => {});
    child.stdin!.end(ids.map((id) => `${id}\n`).join(""));
  });
}

/** `cat-file --batch` answers "<id> <type> <size>\n<bytes>\n" for an object and "<id> missing\n" for one it lacks. */
function batchBlobs(output: Buffer): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  for (let at = 0, end; (end = output.indexOf("\n", at)) >= 0;) {
    const [id, type, size] = output.toString("utf8", at, end).split(" ");
    const next = size === undefined ? end + 1 : end + 1 + Number(size) + 1;
    if (next > output.length) break;
    if (type === "blob") blobs.set(id!, output.subarray(end + 1, next - 1));
    at = next;
  }
  return blobs;
}

export const revParse = async (cwd: string, ref: string) => (await git(cwd, "rev-parse", "--verify", `${ref}^{commit}`)).trim();

/** What git makes of merging `other` into `head` by itself: the tree, with markers where they conflict, and the files that do. */
export function mergeTree(repository: string, head: string, other: string): Promise<{ tree: string; clean: boolean; conflicted: string[] }> {
  return new Promise((resolve, reject) => {
    const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", head, other];
    execFile("git", args, { cwd: repository, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && (error as { code?: unknown }).code !== 1) return reject(new Error(`git merge-tree: ${stderr.trim() || error.message}`));
      const [tree, ...conflicted] = stdout.split("\0").filter(Boolean);
      resolve({ tree: tree!, clean: !error, conflicted });
    });
  });
}
