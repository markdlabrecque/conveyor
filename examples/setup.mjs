// Makes the sample project's repository, and the bare repository that stands for
// its forge, under .conveyor/example. `--fresh` starts both again.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function sample(root) {
  const repo = join(root, "sample-app");
  const forge = join(root, "forge.git");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd });
  cpSync(fileURLToPath(new URL("sample-app", import.meta.url)), repo, { recursive: true });
  git(repo, "init", "--quiet", "--initial-branch=main");
  git(repo, "add", "--all");
  git(repo, "-c", "user.name=Sample", "-c", "user.email=sample@localhost", "commit", "--quiet", "--message", "chore: start");
  git(root, "clone", "--quiet", "--bare", repo, forge);
  return { repo, forge };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../.conveyor/example", import.meta.url));
  if (process.argv.includes("--fresh")) rmSync(root, { recursive: true, force: true });
  if (existsSync(root)) throw new Error(`${root} exists; run with --fresh to start again`);
  mkdirSync(root, { recursive: true });
  const made = sample(root);
  console.log(`repository: ${made.repo}\nforge: ${made.forge}`);
}
