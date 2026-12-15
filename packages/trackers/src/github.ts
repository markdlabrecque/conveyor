// GitHub as ticket source and forge. Everything here runs on this computer: the
// token is sent to GitHub alone, never into a run's container, a command line,
// the journal or a post.
import { execFile } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { type ChangeRequest, type Forge, type TicketComment, type TicketSource, type TrackedTicket } from "@foundry/kernel";

export interface GitHubOptions {
  /** `owner/name`, the one repository the token is used on. */
  repository: string;
  token?: string;
  /** Where GitHub's API and git are. Not read from factory/, so that no definition can send the token elsewhere. */
  api?: string;
  remote?: string;
}

export const REPOSITORY = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;
const TICKET_ID = /^GH-([1-9]\d*)$/;
/** Comments by these may reach an agent's prompt; anyone else can write one on a public repository. */
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
/** Marks what Foundry wrote, so that it is found again and never read as part of a ticket. */
const MARK = "<!-- foundry-";

export const issueNumber = (id: string): number | null => {
  const match = TICKET_ID.exec(id);
  return match ? Number(match[1]) : null;
};

export class GitHubError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

interface Issue { number: number; title: string; body: string | null; state: string; labels: ({ name: string } | string)[]; author_association: string; pull_request?: unknown }
interface Comment { id?: number; body: string | null; author_association: string; user?: { id: number } | null; created_at?: string; updated_at?: string }
interface Pull { html_url: string; title: string; body: string | null; head: { ref: string }; base: { ref: string } }

class Client {
  repository: string;
  #token: string;
  #api: string;
  #remote: string;

  constructor(options: GitHubOptions) {
    this.repository = options.repository;
    // Without the line breaks a pasted token may carry.
    this.#token = (options.token ?? "").replace(/\s/g, "");
    this.#api = options.api ?? "https://api.github.com";
    this.#remote = options.remote ?? `https://github.com/${options.repository}.git`;
  }

  /** Why the repository cannot be used, or null. */
  async problem(): Promise<string | null> {
    if (!REPOSITORY.test(this.repository)) return `"${this.repository}" is not a GitHub repository as owner/name`;
    if (!this.#token) return "FOUNDRY_GITHUB_TOKEN is not set";
    try {
      await this.repo();
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }

  repo(): Promise<{ default_branch: string }> {
    return this.request("GET", "");
  }

  /** `path` is below the repository. */
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    // A user is not below the repository.
    const where = path.startsWith("/users/") ? path : `/repos/${this.repository}${path}`;
    const response = await fetch(`${this.#api}${where}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.#token}`,
        "user-agent": "foundry",
        "x-github-api-version": "2022-11-28",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) {
      let message = "";
      try { message = (JSON.parse(text) as { message?: string }).message ?? ""; } catch { /* not JSON */ }
      throw new GitHubError(`GitHub ${method} /repos/${this.repository}${path}: ${response.status} ${message}`.trim(), response.status);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  /** Every page of a list, up to ten. */
  async list<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const some = await this.request<T[]>("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      all.push(...some);
      if (some.length < 100) break;
    }
    return all;
  }

  get remote(): string { return this.#remote; }

  /**
   * git with this token and nothing of this computer's git setup, so that no
   * other sign-in is used. The token goes in through the environment: a command
   * line can be read by others on the computer.
   */
  git(cwd: string, ...args: string[]): Promise<string> {
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${new URL(this.#remote, "file:///").href}.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${this.#token}`).toString("base64")}`,
    });
    return new Promise((resolve, reject) => {
      execFile("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => (error ? reject(new Error(`git ${args[0]} ${this.repository}: ${stderr.trim() || "failed"}`)) : resolve(stdout)));
    });
  }
}

export class GitHubTickets implements TicketSource {
  #client: Client;
  constructor(options: GitHubOptions) { this.#client = new Client(options); }

  async listReady(label: string): Promise<string[]> {
    const issues = await this.#client.list<Issue>(`/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc`);
    // GitHub lists pull requests as issues too.
    return issues.filter((issue) => !issue.pull_request).map((issue) => `GH-${issue.number}`);
  }

  async get(id: string): Promise<TrackedTicket | null> {
    const number = issueNumber(id);
    if (number === null) return null;
    let issue: Issue;
    try {
      issue = await this.#client.request<Issue>("GET", `/issues/${number}`);
    } catch (error) {
      if (![404, 410].includes((error as GitHubError).status)) throw error;
      // A token that lost the repository also gets 404: the ticket is gone only if the repository still answers.
      await this.#client.repo();
      return null;
    }
    if (issue.pull_request) return null;
    const comments = await this.#client.list<Comment>(`/issues/${number}/comments`);
    return {
      open: issue.state === "open",
      ticket: {
        id,
        title: issue.title,
        body: issue.body ?? "",
        comments: comments.filter((c) => TRUSTED.has(c.author_association) && !c.body?.includes(MARK)).map((c) => c.body ?? ""),
        labels: issue.labels.map((l) => (typeof l === "string" ? l : l.name)),
        priority: 3,
      },
    };
  }

  async comment(id: string, body: string, key: string): Promise<void> {
    const path = `/issues/${issueNumber(id)}/comments`;
    const mark = `${MARK}comment: ${key} -->`;
    if ((await this.#client.list<Comment>(path)).some((c) => c.body?.includes(mark))) return;
    await this.#client.request("POST", path, { body: `${body}\n${mark}\n` });
  }

  async comments(id: string): Promise<TicketComment[]> {
    const all = await this.#client.list<Comment>(`/issues/${issueNumber(id)}/comments`);
    return all
      .filter((c) => c.id !== undefined && c.user && c.created_at && !c.body?.includes(MARK))
      .map((c) => ({
        id: String(c.id), authorId: String(c.user!.id), body: c.body ?? "", createdAt: Date.parse(c.created_at!),
        edited: c.updated_at !== c.created_at,
      }));
  }

  async userId(login: string): Promise<string | null> {
    if (!/^[A-Za-z0-9-]+$/.test(login)) return null;
    try {
      return String((await this.#client.request<{ id: number }>("GET", `/users/${login}`)).id);
    } catch (error) {
      if ((error as GitHubError).status === 404) return null;
      throw error;
    }
  }

  async setLabels(id: string, change: { add: string[]; remove: string[] }): Promise<void> {
    const path = `/issues/${issueNumber(id)}/labels`;
    // Added first: an issue with no label of Foundry's is one whose run is cancelled.
    if (change.add.length) await this.#client.request("POST", path, { labels: change.add });
    for (const label of change.remove) {
      try {
        await this.#client.request("DELETE", `${path}/${encodeURIComponent(label)}`);
      } catch (error) {
        if ((error as GitHubError).status !== 404) throw error;
      }
    }
  }
}

const KEY = /\n*<!-- foundry-key: (\S+) -->\s*$/;

export class GitHubForge implements Forge {
  #client: Client;
  constructor(options: GitHubOptions) { this.#client = new Client(options); }

  problem(): Promise<string | null> {
    return this.#client.problem();
  }

  /**
   * Makes `dir` a bare copy of the repository's branches, or brings it up to
   * date. Runs take their base commit from it.
   */
  async mirror(dir: string): Promise<void> {
    if (!(await stat(dir).catch(() => null))) {
      await mkdir(dir, { recursive: true });
      await this.#client.git(dir, "init", "--quiet", "--bare");
      await this.#client.git(dir, "config", "foundry.mirror", this.#client.repository);
    }
    // The fetch below overwrites and removes branches, so only a copy made here is touched.
    const made = await this.#client.git(dir, "config", "--local", "--get", "foundry.mirror").catch(() => "");
    if (made.trim() !== this.#client.repository) throw new Error(`${dir} is not Foundry's copy of ${this.#client.repository}`);
    const { default_branch } = await this.#client.repo();
    await this.#client.git(dir, "fetch", "--quiet", "--prune", "--no-tags", this.#client.remote, "+refs/heads/*:refs/heads/*");
    await this.#client.git(dir, "symbolic-ref", "HEAD", `refs/heads/${default_branch}`);
  }

  /** Never overwrites: a branch that holds other commits stays as it is. */
  async pushBranch(push: { repository: string; commit: string; branch: string }): Promise<void> {
    await this.#client.git(push.repository, "push", "--quiet", this.#client.remote, `${push.commit}:refs/heads/${push.branch}`);
  }

  async findChangeRequest(branch: string): Promise<ChangeRequest | null> {
    const owner = this.#client.repository.split("/")[0];
    const [pull] = await this.#client.request<Pull[]>("GET", `/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=1`);
    return pull ? change(pull) : null;
  }

  async openChangeRequest(request: Omit<ChangeRequest, "url" | "base"> & { base?: string }): Promise<ChangeRequest> {
    const pull = await this.#client.request<Pull>("POST", "/pulls", {
      title: request.title,
      head: request.branch,
      base: request.base ?? (await this.#client.repo()).default_branch,
      body: `${request.body}\n<!-- foundry-key: ${request.key} -->\n`,
    });
    return change(pull);
  }
}

function change(pull: Pull): ChangeRequest {
  const body = (pull.body ?? "").replace(/\r\n/g, "\n");
  return {
    url: pull.html_url,
    branch: pull.head.ref,
    base: pull.base.ref,
    title: pull.title,
    body: body.replace(KEY, "\n"),
    key: KEY.exec(body)?.[1] ?? "",
  };
}
