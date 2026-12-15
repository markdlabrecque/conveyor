import { execFile } from "node:child_process";

/** Runs git with hooks off and without any repository variables inherited from the caller. */
export function git(cwd: string, ...args: string[]): Promise<string> {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete env[name];
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Foundry", "-c", "user.email=foundry@localhost", "-c", "commit.gpgsign=false", ...args],
      { cwd, env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => (error ? reject(new Error(`git ${args.join(" ")}: ${stderr.trim() || error.message}`)) : resolve(stdout)),
    );
  });
}

export const revParse = async (cwd: string, ref: string) => (await git(cwd, "rev-parse", "--verify", `${ref}^{commit}`)).trim();
