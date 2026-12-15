// Where a run's commands execute. The sandbox implements this with one container
// per run; LocalExecutor uses a plain directory and isolates nothing.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, revParse } from "./git.ts";
import { alive, processStart } from "./process.ts";
import type { Environment } from "./types.ts";

export interface CommandResult { exitCode: number; output: string }

export interface Workspace {
  dir: string;
  run(command: string, signal: AbortSignal): Promise<CommandResult>;
  /** Commits the tree to refs/foundry/steps/<n> and returns the commit. */
  checkpoint(n: number): Promise<string>;
  /** Returns the tree to a checkpoint. Ignored files, such as installed dependencies, stay. */
  reset(ref: string): Promise<void>;
  dispose(): Promise<void>;
}

/** What an executor is given to make a run's workspace. */
export interface RunSpec {
  runId: string;
  /** The run's folder on this computer. */
  dir: string;
  repo: string;
  baseCommit: string;
  environment: Environment;
  /** The image the run's manifest pinned; null when the executor uses none. */
  image?: string | null;
  /** The project's additions to the environment's egress list. */
  egress?: string[];
}

export interface Executor {
  /** The image and agent version a run will use, recorded in its manifest. */
  describe?(environment: Environment): Promise<{ image: string | null; claudeCode: string | null }>;
  /** Removes what killed engines left behind. Called before an engine drives its first run. */
  sweep?(): Promise<void>;
  prepare(run: RunSpec): Promise<Workspace>;
}

export class LocalExecutor implements Executor {
  async prepare(run: RunSpec): Promise<Workspace> {
    const dir = join(run.dir, "workspace");
    const ready = join(dir, ".git", "foundry-ready");
    if (!existsSync(ready)) {
      await rm(dir, { recursive: true, force: true });
      await git(run.repo, "clone", "--quiet", "--no-hardlinks", "--no-checkout", run.repo, dir);
      await git(dir, "checkout", "--quiet", "--detach", run.baseCommit);
      await git(dir, "remote", "remove", "origin");
      await writeFile(ready, "");
    }
    return new LocalWorkspace(dir);
  }
}

class LocalWorkspace implements Workspace {
  dir: string;
  constructor(dir: string) { this.dir = dir; }

  get #pidFile() { return join(this.dir, ".git", "foundry-command"); }

  async run(command: string, signal: AbortSignal): Promise<CommandResult> {
    signal.throwIfAborted();
    // Its own process group, so a timeout or a cancel stops everything it started.
    const child = spawn("sh", ["-c", command], { cwd: this.dir, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > 4_000_000) output = output.slice(-2_000_000);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const kill = () => killGroup(child.pid!);
    signal.addEventListener("abort", kill, { once: true });
    const exit = new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 128));
    });
    try {
      await writeFile(this.#pidFile, `${child.pid} ${processStart(child.pid!) ?? ""}`);
      const exitCode = await exit;
      signal.throwIfAborted();
      return { exitCode, output };
    } finally {
      signal.removeEventListener("abort", kill);
      await rm(this.#pidFile, { force: true });
    }
  }

  /** Stops a command left running by an engine that was killed. */
  async #stopLeftover(): Promise<void> {
    const text = await readFile(this.#pidFile, "utf8").catch(() => null);
    if (!text) return;
    const [pid, start] = text.split(" ");
    if (start && alive(Number(pid), start)) killGroup(Number(pid));
    await rm(this.#pidFile, { force: true });
  }

  async checkpoint(n: number): Promise<string> {
    await git(this.dir, "add", "--all");
    if ((await git(this.dir, "status", "--porcelain")).trim()) {
      await git(this.dir, "commit", "--quiet", "--no-verify", "--message", `foundry: step ${n}`);
    }
    const commit = await revParse(this.dir, "HEAD");
    await git(this.dir, "update-ref", `refs/foundry/steps/${n}`, commit);
    return commit;
  }

  async reset(ref: string): Promise<void> {
    await this.#stopLeftover();
    await rm(join(this.dir, ".git", "index.lock"), { force: true });
    await git(this.dir, "checkout", "--quiet", "--force", "--detach", ref);
    await git(this.dir, "clean", "--quiet", "--force", "-d");
  }

  async dispose(): Promise<void> {}
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // It has already ended.
  }
}
