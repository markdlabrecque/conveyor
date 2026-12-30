// Where a run's commands execute. The sandbox implements this with one container
// per run; LocalExecutor uses a plain directory and isolates nothing.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, revParse } from "./git.ts";
import { alive, processStart } from "./process.ts";
import type { BrowseRequest, Browsed } from "./browse.ts";
import type { CaptureRequest, Captured } from "./capture.ts";
import type { SiteLoad } from "./site.ts";
import type { Environment } from "./types.ts";

export interface CommandResult { exitCode: number; output: string }

export interface Workspace {
  dir: string;
  /** A git repository on this computer that holds the base commit and every checkpoint. */
  repository: string;
  run(command: string, signal: AbortSignal): Promise<CommandResult>;
  /** Makes a commit of the project's repository, with its history, available to the run. */
  bring(repo: string, commit: string): Promise<void>;
  /** Runs the environment's setup, once the workspace stands on the base commit. */
  setup?(): Promise<void>;
  /** Puts every service back as setup left it, so that each gate command starts from the same state. */
  resetServices?(): Promise<void>;
  /** What changed between two commits of the run, as a patch. */
  diff(from: string, to: string): Promise<string>;
  /** Commits the tree to refs/conveyor/steps/<n> and returns the commit. */
  checkpoint(n: number): Promise<string>;
  /** Returns the tree to a checkpoint. Ignored files, such as installed dependencies, stay. */
  reset(ref: string): Promise<void>;
  /** How the package cache served setup: filled from it, read from it, or not used. Set once setup has run. */
  cache?: "filled" | "hit" | "none";
  /**
   * Fetches the packages of the folders a step changed: install scripts off with only their registries open, then
   * build scripts with no network. Config files that could redirect a registry are taken from `base`.
   */
  fetchDependencies?(fetch: { base: string; commands: { fetch: string; build: string | null }[]; hosts: string[]; configs: string[] }): Promise<void>;
  /**
   * Starts the project's app in this workspace and takes the pictures of its pages in a browser of its own, then stops
   * both and puts the tree back, ignored files included, so that a later gate sees what an earlier one saw. Absent where
   * there is no browser; the browser step then says the change was not verified in one.
   */
  browse?(request: BrowseRequest, signal: AbortSignal): Promise<Browsed>;
  /** Runs work on a fresh container and reports its peak memory and the network attempts it made, where known. */
  observe?<T>(work: () => Promise<T>): Promise<{ value: T; peakMb: number | null; network: string[] | null }>;
  /** The decisions the egress proxy has logged so far, by host: how many were allowed. */
  egress?(): Promise<{ host: string; allowed: boolean }[]>;
  /**
   * Runs work while the egress proxy accepts any public host on ports 80 and 443; inward and private addresses stay
   * refused. It closes when work ends, failure included, ending every process work left. Returns the hosts reached.
   */
  openNetwork?<T>(work: () => Promise<T>): Promise<{ value: T; hosts: string[] }>;
  /**
   * Loads a site project's snapshot into the run and serves the site at SITE_URL, from then on also after every
   * restart. Its errors name only the phase and the exit code, never what the snapshot holds.
   */
  loadSite?(load: SiteLoad, signal: AbortSignal): Promise<void>;
  /**
   * Photographs every listed page of the site that is already running, full page at 1440 px, in Conveyor's own browser
   * with no outside network. It leaves both the tree and the app as they are. Absent where there is no browser.
   */
  capture?(request: CaptureRequest, signal: AbortSignal): Promise<Captured>;
  dispose(): Promise<void>;
}

/** What an executor is given to make a run's workspace. */
export interface RunSpec {
  runId: string;
  /** The project's id, which keys its package cache. */
  project?: string;
  /** The run's folder on this computer. */
  dir: string;
  repo: string;
  baseCommit: string;
  /** A commit the run merges into its base; the workspace holds it too. */
  merge?: string;
  environment: Environment;
  /** The image the run's manifest pinned; null when the executor uses none. */
  image?: string | null;
  /** The project's additions to the environment's egress list. */
  egress?: string[];
}

export interface Executor {
  /** The image and agent version a run will use, recorded in its manifest. */
  describe?(environment: Environment): Promise<{ image: string | null; claudeCode: string | null; pi?: string | null }>;
  /** Removes what killed engines left behind. Called before an engine drives its first run. */
  sweep?(): Promise<void>;
  prepare(run: RunSpec): Promise<Workspace>;
}

export class LocalExecutor implements Executor {
  async prepare(run: RunSpec): Promise<Workspace> {
    const dir = join(run.dir, "workspace");
    const ready = join(dir, ".git", "conveyor-ready");
    // A workspace a run is part-way through is never cloned again, whichever name marked it.
    if (!existsSync(ready) && !existsSync(join(dir, ".git", "foundry-ready"))) {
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

  get repository() { return this.dir; }

  async bring(repo: string, commit: string): Promise<void> {
    await git(this.dir, "fetch", "--quiet", "--no-tags", repo, commit);
  }

  diff(from: string, to: string) { return patch(this.dir, from, to); }

  get #pidFile() { return join(this.dir, ".git", "conveyor-command"); }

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
    for (const file of [this.#pidFile, join(this.dir, ".git", "foundry-command")]) {
      const text = await readFile(file, "utf8").catch(() => null);
      if (!text) continue;
      const [pid, start] = text.split(" ");
      if (start && alive(Number(pid), start)) killGroup(Number(pid));
      await rm(file, { force: true });
    }
  }

  async checkpoint(n: number): Promise<string> {
    await git(this.dir, "add", "--all");
    if ((await git(this.dir, "status", "--porcelain")).trim()) {
      await git(this.dir, "commit", "--quiet", "--no-verify", "--message", `conveyor: step ${n}`);
    }
    const commit = await revParse(this.dir, "HEAD");
    await git(this.dir, "update-ref", `refs/conveyor/steps/${n}`, commit);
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

const DIFF_LIMIT = 200_000;

/** A patch read by git on this computer, with nothing a tree's attributes could make it run. */
export async function patch(repository: string, from: string, to: string): Promise<string> {
  const text = await git(repository, "diff", "--no-ext-diff", "--no-textconv", "--no-color", from, to, "--");
  return text.length <= DIFF_LIMIT ? text
    : `${text.slice(0, DIFF_LIMIT)}\n[The diff is cut here, after ${DIFF_LIMIT} of ${text.length} characters. Read the files for the rest.]\n`;
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // It has already ended.
  }
}
