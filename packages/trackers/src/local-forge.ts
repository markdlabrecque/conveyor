// A forge without a host: a bare git repository on disk. Its change requests are
// files inside it, one to a branch, so that the whole flow runs on this computer.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { git, type ChangeRequest, type Forge } from "@conveyor/kernel";

export class LocalForge implements Forge {
  dir: string;
  constructor(dir: string) { this.dir = resolve(dir); }

  /** Why this is not a bare repository, or null. */
  async problem(): Promise<string | null> {
    const bare = await git(this.dir, "rev-parse", "--is-bare-repository").catch(() => "");
    return bare.trim() === "true" ? null : `${this.dir} is not a bare git repository`;
  }

  /** Never overwrites: a branch that holds other commits stays as it is. */
  async pushBranch(push: { repository: string; commit: string; branch: string }): Promise<void> {
    await git(push.repository, "push", "--quiet", this.dir, `${push.commit}:refs/heads/${push.branch}`);
  }

  async fetchBranch(repository: string, branch: string): Promise<string | null> {
    if (!(await git(this.dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(() => ""))) return null;
    await git(repository, "fetch", "--quiet", "--no-tags", this.dir, `+refs/heads/${branch}:refs/conveyor/tip`);
    return (await git(repository, "rev-parse", "refs/conveyor/tip")).trim();
  }

  #file(branch: string, extension: "json" | "md"): string {
    return join(this.dir, "change-requests", `${branch.replaceAll("/", "--")}.${extension}`);
  }

  async findChangeRequest(branch: string): Promise<ChangeRequest | null> {
    const text = await readFile(this.#file(branch, "json"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return text === null ? null : (JSON.parse(text) as ChangeRequest);
  }

  async openChangeRequest(request: Omit<ChangeRequest, "url" | "base"> & { base?: string }): Promise<ChangeRequest> {
    const base = request.base ?? (await git(this.dir, "symbolic-ref", "--short", "HEAD")).trim();
    const made: ChangeRequest = { ...request, base, url: pathToFileURL(this.#file(request.branch, "md")).href };
    await mkdir(join(this.dir, "change-requests"), { recursive: true });
    await writeFile(this.#file(request.branch, "md"), `# ${made.title}\n\n${made.body}`);
    // The record last: a request is found only once both files are whole.
    await writeFile(this.#file(request.branch, "json"), `${JSON.stringify(made, null, 2)}\n`);
    return made;
  }
}
