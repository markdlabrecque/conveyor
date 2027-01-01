// GitHub as ticket source and forge. Everything here runs on this computer: the
// token is sent to GitHub alone, never into a run's container, a command line,
// the journal or a post.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  checkPng, type ChangeCommit, type ChangeRequest, type FailedCheck, type Forge, type MergeResult, type ReviewForge, type ReviewThread, type TicketComment,
  type CommentReactions, type TicketSource, type TrackedTicket,
} from "@conveyor/kernel";
import { holdsMark, isConveyorCommand, isOwnText, OWN_KEY } from "./commands.ts";
import { CONVEYOR_EMAIL } from "./deliver.ts";
import { type GitHubApp } from "./github-app.ts";
import { updateMirror } from "./mirror.ts";
import { ticketNumber } from "./ticket-id.ts";

export interface GitHubOptions {
  /** `owner/name`, the one repository the token is used on. */
  repository: string;
  token?: string;
  /** A GitHub App to sign in with instead of a personal token: its installation tokens are made and renewed here. */
  app?: GitHubApp;
  /** Where GitHub's API and git are. Not read from factory/, so that no definition can send the token elsewhere. */
  api?: string;
  remote?: string;
  /** Where GitHub's pages are, which a picture's link points at. */
  web?: string;
  /** What starts the project's ticket ids, such as FLT in FLT-12. Default: GH. Old GH-n ids are read either way. */
  prefix?: string;
  /** The prefix of the project's id under the other product name, so tickets stored with it are still found. */
  otherPrefix?: string;
}

export const REPOSITORY = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;
/** Comments by these may reach an agent's prompt; anyone else can write one on a public repository. */
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
/** Marks what Conveyor wrote, so that it is found again and never read as part of a ticket. */
const MARK = "<!-- conveyor-";
const LABEL_COLOR = "1d76db";
const LABEL_DESCRIPTION = "Conveyor starts a run on this issue";

export const issueNumber = (id: string, prefix = "GH", other?: string): number | null =>
  ticketNumber(id, prefix, "GH") ?? (other ? ticketNumber(id, other) : null);

export class GitHubError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

interface Issue { number: number; title: string; body: string | null; state: string; labels: ({ name: string } | string)[]; author_association: string; pull_request?: unknown }
interface Comment { id?: number; body: string | null; author_association: string; user?: { id: number } | null; created_at?: string; updated_at?: string }
interface Pull { number: number; html_url: string; title: string; body: string | null; head: { ref: string; sha?: string }; base: { ref: string }; state?: string; merged_at?: string | null; mergeable?: boolean | null; mergeable_state?: string; node_id?: string; auto_merge?: object | null }

class Client {
  repository: string;
  #token: string;
  #app: GitHubApp | undefined;
  #api: string;
  #remote: string;
  #web: string;

  constructor(options: GitHubOptions) {
    this.repository = options.repository;
    // Without the line breaks a pasted token may carry.
    this.#token = (options.token ?? "").replace(/\s/g, "");
    this.#app = options.app;
    this.#api = options.api ?? "https://api.github.com";
    this.#remote = options.remote ?? `https://github.com/${options.repository}.git`;
    this.#web = options.web ?? "https://github.com";
  }

  get web(): string { return this.#web; }

  /** Why the repository cannot be used, or null. */
  async problem(): Promise<string | null> {
    if (!REPOSITORY.test(this.repository)) return `"${this.repository}" is not a GitHub repository as owner/name`;
    if (!this.#token && !this.#app) return "CONVEYOR_GITHUB_TOKEN is not set";
    try {
      await this.repo();
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }

  /** The token to send now: the personal one, or the app's installation token for this repository, renewed when it is near its end. */
  async bearer(): Promise<string> {
    if (!this.#app) return this.#token;
    const token = await this.#app.token(this.repository);
    if (!token) throw new GitHubError(`the GitHub App is not installed on ${this.repository}`, 404);
    return token;
  }

  /** Null for a personal token, which GitHub does not say this of. */
  async workflowsRefused(): Promise<string | null> {
    if (!this.#app || (await this.#app.mayChangeWorkflows(this.repository))) return null;
    return "GitHub refuses a push that changes files under .github/workflows from Conveyor's GitHub App, because the app has no workflows permission";
  }

  /** Who Conveyor writes as, when it is an app: its bot user's id. */
  async selfId(): Promise<string | null> {
    return this.#app ? (await this.#app.identity()).botId : null;
  }

  repo(): Promise<{ default_branch: string }> {
    return this.request("GET", "");
  }

  /** `path` is below the repository. */
  async request<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    // A user is not below the repository.
    const where = path.startsWith("/users/") ? path : `/repos/${this.repository}${path}`;
    const bearer = await this.bearer();
    const response = await fetch(`${this.#api}${where}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${bearer}`,
        "user-agent": "conveyor",
        "x-github-api-version": "2022-11-28",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    // A token GitHub refuses before its hour is made again at the next request.
    if (response.status === 401 && this.#app) {
      this.#app.forget(this.repository);
      if (!retried) return this.request(method, path, body, true);
    }
    if (!response.ok) {
      let message = "";
      try { message = (JSON.parse(text) as { message?: string }).message ?? ""; } catch { /* not JSON */ }
      throw new GitHubError(`GitHub ${method} /repos/${this.repository}${path}: ${response.status} ${message}`.trim(), response.status);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  /** A GraphQL query, which is how GitHub tells whether a review thread is resolved. */
  async graphql<T>(query: string, variables: { [name: string]: unknown }): Promise<T> {
    const bearer = await this.bearer();
    const response = await fetch(`${this.#api}/graphql`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { accept: "application/json", authorization: `Bearer ${bearer}`, "user-agent": "conveyor", "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const text = await response.text();
    if (!response.ok) throw new GitHubError(`GitHub POST /graphql: ${response.status}`, response.status);
    const answer = JSON.parse(text) as { data?: T; errors?: { message: string }[] };
    if (answer.errors?.length || !answer.data) throw new GitHubError(`GitHub POST /graphql: ${answer.errors?.[0]?.message ?? "no data"}`, 200);
    return answer.data;
  }

  /**
   * A job's log. GitHub answers with a redirect to a signed address: it is followed without the token, so that
   * the token goes to GitHub alone.
   */
  async log(jobId: number): Promise<string> {
    const bearer = await this.bearer();
    const first = await fetch(`${this.#api}/repos/${this.repository}/actions/jobs/${jobId}/logs`, {
      redirect: "manual", signal: AbortSignal.timeout(30_000),
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${bearer}`, "user-agent": "conveyor", "x-github-api-version": "2022-11-28" },
    });
    if (first.status >= 300 && first.status < 400) {
      const where = first.headers.get("location");
      if (!where) throw new GitHubError("GitHub job log: redirect without a place", first.status);
      const next = await fetch(new URL(where, this.#api), { redirect: "error", signal: AbortSignal.timeout(30_000) });
      if (!next.ok) throw new GitHubError(`GitHub job log: ${next.status}`, next.status);
      return next.text();
    }
    if (!first.ok) throw new GitHubError(`GitHub job log: ${first.status}`, first.status);
    return first.text();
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
  async git(cwd: string, ...args: string[]): Promise<string> {
    const bearer = await this.bearer();
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${new URL(this.#remote, "file:///").href}.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${bearer}`).toString("base64")}`,
    });
    return new Promise((resolve, reject) => {
      execFile("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => (error ? reject(new Error(`git ${args[0]} ${this.repository}: ${stderr.trim() || "failed"}`)) : resolve(stdout)));
    });
  }
}

export class GitHubTickets implements TicketSource {
  #client: Client;
  #prefix: string;
  #other: string | undefined;
  constructor(options: GitHubOptions) { this.#client = new Client(options); this.#prefix = options.prefix ?? "GH"; this.#other = options.otherPrefix; }
  #number(id: string): number | null { return issueNumber(id, this.#prefix, this.#other); }

  async reachable(): Promise<boolean> {
    return this.#client.repo().then(() => true, (error) => {
      // What GitHub answers for a repository the token was not given.
      if ((error as GitHubError).status === 404) return false;
      throw error;
    });
  }

  async ensureLabel(label: string): Promise<boolean> {
    try {
      await this.#client.request("GET", `/labels/${encodeURIComponent(label)}`);
      return false;
    } catch (error) {
      if ((error as GitHubError).status !== 404) throw error;
    }
    await this.#client.request("POST", "/labels", { name: label, color: LABEL_COLOR, description: LABEL_DESCRIPTION });
    return true;
  }

  async listReady(label: string): Promise<string[]> {
    const issues = await this.#client.list<Issue>(`/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc`);
    // GitHub lists pull requests as issues too.
    return issues.filter((issue) => !issue.pull_request).map((issue) => `${this.#prefix}-${issue.number}`);
  }

  async get(id: string): Promise<TrackedTicket | null> {
    const number = this.#number(id);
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
    const selfId = await this.#client.selfId();
    const comments = (await this.#client.list<Comment>(`/issues/${number}/comments`)).filter((c) => String(c.user?.id) !== selfId);
    return {
      open: issue.state === "open",
      ticket: {
        id,
        title: issue.title,
        body: issue.body ?? "",
        comments: comments.filter((c) => TRUSTED.has(c.author_association) && !isOwnText(c.body ?? "") && !isConveyorCommand(c.body ?? "")).map((c) => c.body ?? ""),
        labels: issue.labels.map((l) => (typeof l === "string" ? l : l.name)),
        priority: 3,
      },
    };
  }

  async comment(id: string, body: string, key: string): Promise<void> {
    await post(this.#client, `/issues/${this.#number(id)}/comments`, body, key);
  }

  async comments(id: string): Promise<TicketComment[]> {
    return comments(await this.#client.list<Comment>(`/issues/${this.#number(id)}/comments`), await this.#client.selfId());
  }

  async reactions(id: string, key: string): Promise<CommentReactions | null> {
    const own = (await this.#client.list<Comment>(`/issues/${this.#number(id)}/comments`)).find((c) => c.id !== undefined && holdsMark(c.body ?? "", `comment: ${key}`));
    if (!own) return null;
    const all = await this.#client.list<{ content: string; user?: { id: number } | null; created_at?: string }>(`/issues/comments/${own.id}/reactions`);
    return {
      commentId: String(own.id), edited: own.updated_at !== own.created_at,
      thumbsUp: all.filter((r) => r.content === "+1" && r.user && r.created_at).map((r) => ({ userId: String(r.user!.id), createdAt: Date.parse(r.created_at!) })),
    };
  }

  async labeledBy(id: string, label: string): Promise<{ userId: string; createdAt: number } | null> {
    const events = await this.#client.list<{ event: string; label?: { name: string } | null; actor?: { id: number } | null; created_at?: string }>(`/issues/${this.#number(id)}/events`);
    const added = events.filter((e) => e.event === "labeled" && e.label?.name === label && e.actor && e.created_at)
      .map((e) => ({ userId: String(e.actor!.id), createdAt: Date.parse(e.created_at!) })).sort((a, b) => a.createdAt - b.createdAt);
    return added.at(-1) ?? null;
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

  async close(id: string): Promise<void> {
    await this.#client.request("PATCH", `/issues/${this.#number(id)}`, { state: "closed", state_reason: "completed" });
  }

  async setLabels(id: string, change: { add: string[]; remove: string[] }): Promise<void> {
    const path = `/issues/${this.#number(id)}/labels`;
    // Added first: an issue with no label of Conveyor's is one whose run is cancelled.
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

interface Thread {
  isResolved: boolean; path?: string | null; line?: number | null;
  comments: { nodes: { body: string; authorAssociation: string; author?: { login: string } | null }[] };
}
interface CheckRun { id: number; name: string; conclusion: string | null; output?: { title?: string | null; summary?: string | null; text?: string | null } }

const THREADS = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved path line comments(first:50){nodes{body authorAssociation author{login}}}}}}}}`;
const ENABLE_AUTO_MERGE = `mutation($input:EnablePullRequestAutoMergeInput!){enablePullRequestAutoMerge(input:$input){clientMutationId}}`;
const DISABLE_AUTO_MERGE = `mutation($input:DisablePullRequestAutoMergeInput!){disablePullRequestAutoMerge(input:$input){clientMutationId}}`;

/** The comments of people, as the tracker's own ids and times give them. */
function comments(all: Comment[], selfId: string | null): TicketComment[] {
  return all
    // Conveyor's own are found by what it signs with and, as an app, by the id GitHub gives what it writes.
    .filter((c) => c.id !== undefined && c.user && c.created_at && !isOwnText(c.body ?? "") && String(c.user.id) !== selfId)
    .map((c) => ({
      id: String(c.id), authorId: String(c.user!.id), body: c.body ?? "", createdAt: Date.parse(c.created_at!),
      edited: c.updated_at !== c.created_at,
    }));
}

async function post(client: Client, path: string, body: string, key: string): Promise<void> {
  const mark = `${MARK}comment: ${key} -->`;
  if ((await client.list<Comment>(path)).some((c) => holdsMark(c.body ?? "", `comment: ${key}`))) return;
  await client.request("POST", path, { body: `${body}\n${mark}\n` });
}

/** The branch that holds the pictures. */
export const EVIDENCE_BRANCH = "conveyor-evidence";

/** How long, and how often, a merge waits for GitHub to work out whether a pull request has conflicts. */
export const MERGEABLE_WAIT = { tries: 5, ms: 1000 };
/** States in which GitHub would refuse the merge, or Conveyor should not try it. `blocked` waits for auto-merge instead. */
const UNMERGEABLE = new Set(["dirty", "behind", "unknown", "draft"]);

export class GitHubForge implements Forge, ReviewForge {
  #client: Client;
  constructor(options: GitHubOptions) { this.#client = new Client(options); }

  problem(): Promise<string | null> {
    return this.#client.problem();
  }

  workflowsRefused(): Promise<string | null> {
    return this.#client.workflowsRefused();
  }

  /**
   * Makes `dir` a bare copy of the repository's branches, or brings it up to
   * date. Runs take their base commit from it.
   */
  async mirror(dir: string): Promise<void> {
    const client = this.#client;
    await updateMirror(dir, {
      repository: client.repository, remote: client.remote, git: (cwd, ...args) => client.git(cwd, ...args),
      defaultBranch: async () => (await client.repo()).default_branch,
    });
  }

  /**
   * GitHub documents its image upload only for a person's OAuth or classic token, and Conveyor signs in as an app. A
   * picture is instead a file of a branch that shares no history with the code, is never merged, and starts no CI: its
   * first commit has no parent, and every commit says `[skip ci]`. Only a checked PNG is written. The link names the
   * commit, so the picture stays what it was; it opens for whoever may read the repository, which is everyone on a public
   * one and nobody else on a private one. The same bytes are written once: a delivery tried again finds
   * its pictures there and pushes nothing.
   */
  async upload(file: { name: string; bytes: Buffer }): Promise<{ url: string }> {
    const checked = checkPng(file.bytes);
    if (!checked.ok) throw new Error(`not a PNG within the size cap: ${checked.reason}`);
    // Named by its bytes alone: the same picture of a revision, a retry or another ticket is one file.
    const path = `pictures/${createHash("sha256").update(file.bytes).digest("hex").slice(0, 32)}.png`;
    const client = this.#client;
    const branch = EVIDENCE_BRANCH;
    for (let attempt = 0; attempt < 4; attempt++) {
      const head = await client.request<{ object: { sha: string } }>("GET", `/git/ref/heads/${branch}`).then((r) => r.object.sha, (error) => {
        if ((error as GitHubError).status === 404) return null;
        throw error;
      });
      const link = (commit: string) => ({ url: `${client.web}/${client.repository}/blob/${commit}/${path}?raw=true` });
      if (head) {
        const there = await client.request("GET", `/contents/${path}?ref=${head}`).then(() => true, (error) => {
          if ((error as GitHubError).status === 404) return false;
          throw error;
        });
        if (there) return link(head);
      }
      const blob = await client.request<{ sha: string }>("POST", "/git/blobs", { content: file.bytes.toString("base64"), encoding: "base64" });
      const base = head ? (await client.request<{ tree: { sha: string } }>("GET", `/git/commits/${head}`)).tree.sha : undefined;
      const tree = await client.request<{ sha: string }>("POST", "/git/trees", { ...(base && { base_tree: base }), tree: [{ path, mode: "100644", type: "blob", sha: blob.sha }] });
      const commit = await client.request<{ sha: string }>("POST", "/git/commits", {
        message: `Picture ${path}\n\n[skip ci]`, tree: tree.sha, parents: head ? [head] : [],
      });
      try {
        // Never forced: a branch that moved meanwhile is read again and built on.
        if (head) await client.request("PATCH", `/git/refs/heads/${branch}`, { sha: commit.sha, force: false });
        else await client.request("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
      } catch (error) {
        if ((error as GitHubError).status === 422 && attempt < 3) continue;
        throw error;
      }
      return link(commit.sha);
    }
    throw new Error("the pictures branch kept moving");
  }

  /** Never overwrites: a branch that holds other commits stays as it is. */
  async pushBranch(push: { repository: string; commit: string; branch: string }): Promise<void> {
    await this.#client.git(push.repository, "push", "--quiet", this.#client.remote, `${push.commit}:refs/heads/${push.branch}`);
  }

  async fetchBranch(repository: string, branch: string): Promise<string | null> {
    const ref = `refs/heads/${branch}`;
    const listed = await this.#client.git(repository, "ls-remote", this.#client.remote, ref);
    if (!listed.trim()) return null;
    await this.#client.git(repository, "fetch", "--quiet", "--no-tags", this.#client.remote, `+${ref}:refs/conveyor/tip`);
    return (await this.#client.git(repository, "rev-parse", "refs/conveyor/tip")).trim();
  }

  async threads(request: ChangeRequest): Promise<ReviewThread[]> {
    const [owner, name] = this.#client.repository.split("/") as [string, string];
    const data = await this.#client.graphql<{ repository: { pullRequest: { reviewThreads: { nodes: Thread[] } } } }>(
      THREADS, { owner, name, number: Number(request.id) });
    return data.repository.pullRequest.reviewThreads.nodes
      .filter((t) => !t.isResolved)
      .map((t) => ({
        path: t.path ?? null, line: t.line ?? null,
        comments: t.comments.nodes.filter((c) => TRUSTED.has(c.authorAssociation)).map((c) => ({ author: c.author?.login ?? "unknown", body: c.body })),
      }))
      .filter((t) => t.comments.length);
  }

  async failedChecks(request: ChangeRequest): Promise<FailedCheck[]> {
    if (!request.headSha) return [];
    const runs = await this.#client.request<{ check_runs: CheckRun[] }>("GET", `/commits/${request.headSha}/check-runs?per_page=100`);
    const failed = runs.check_runs.filter((r) => r.conclusion === "failure" || r.conclusion === "timed_out");
    const out: FailedCheck[] = [];
    for (const run of failed) {
      // A check of Actions has the id of its job, and a log. Another app's check has a summary only.
      const log = await this.#client.log(run.id).catch(() => [run.output?.title, run.output?.summary, run.output?.text].filter(Boolean).join("\n"));
      out.push({ name: run.name, log });
    }
    return out;
  }

  async commits(request: ChangeRequest): Promise<ChangeCommit[]> {
    const all = await this.#client.list<{ sha: string; author?: { id: number } | null; committer?: { id: number } | null; commit: { author?: { email?: string } } }>(`/pulls/${request.id}/commits`);
    const selfId = await this.#client.selfId();
    // What the app pushed is Conveyor's, by the id GitHub gives it as well as by the email Conveyor signs with.
    return all.map((c) => ({
      sha: c.sha,
      authorEmail: selfId && (String(c.author?.id) === selfId || String(c.committer?.id) === selfId) ? CONVEYOR_EMAIL : c.commit.author?.email ?? "",
    }));
  }

  async comments(request: ChangeRequest): Promise<TicketComment[]> {
    return comments(await this.#client.list<Comment>(`/issues/${request.id}/comments`), await this.#client.selfId());
  }

  async comment(request: ChangeRequest, body: string, key: string): Promise<void> {
    await post(this.#client, `/issues/${request.id}/comments`, body, key);
  }

  /**
   * Only an open pull request into `base` that GitHub calls mergeable is merged. One GitHub calls blocked, by required
   * checks or reviews, gets GitHub's auto-merge at the delivered commit instead, and GitHub merges it later. A refusal is
   * told, never forced.
   */
  async merge(request: ChangeRequest, options: { base: string; method: "squash" | "merge"; headSha?: string }): Promise<MergeResult> {
    let pull = await this.#client.request<Pull>("GET", `/pulls/${request.id}`);
    // GitHub works out `mergeable` after it is asked; null means not yet.
    for (let tries = 1; pull.mergeable == null && pull.state === "open" && tries < MERGEABLE_WAIT.tries; tries++) {
      await new Promise((resolve) => setTimeout(resolve, MERGEABLE_WAIT.ms));
      pull = await this.#client.request<Pull>("GET", `/pulls/${request.id}`);
    }
    const why = unmergeable(pull, options.base);
    if (why) return { merged: false, reason: why };
    return pull.mergeable_state === "blocked" ? this.#queue(request, pull, options) : this.#put(request, options);
  }

  async #put(request: ChangeRequest, options: { method: "squash" | "merge"; headSha?: string }): Promise<MergeResult> {
    try {
      const done = await this.#client.request<{ merged?: boolean; message?: string }>("PUT", `/pulls/${request.id}/merge`, {
        merge_method: options.method, ...(options.headSha && { sha: options.headSha }),
      });
      return done?.merged === false ? { merged: false, reason: `GitHub did not merge: ${done.message ?? "no reason given"}` } : { merged: true };
    } catch (error) {
      if (error instanceof GitHubError && [403, 405, 409].includes(error.status)) return { merged: false, reason: error.message };
      throw error;
    }
  }

  /**
   * Turns on GitHub's auto-merge, refused by GitHub when the head is no longer the delivered commit. After another
   * refusal the pull request is read once more, and merged now if GitHub would take it.
   */
  async #queue(request: ChangeRequest, pull: Pull, options: { base: string; method: "squash" | "merge"; headSha?: string }): Promise<MergeResult> {
    try {
      await this.#client.graphql(ENABLE_AUTO_MERGE, {
        input: { pullRequestId: pull.node_id, mergeMethod: options.method === "merge" ? "MERGE" : "SQUASH", expectedHeadOid: options.headSha ?? pull.head.sha },
      });
      return { merged: false, queued: true };
    } catch (error) {
      if (!(error instanceof GitHubError) || ![200, 403].includes(error.status)) throw error;
      const message = error.message.replace(/^GitHub POST \/graphql: /, "");
      if (/already/i.test(message)) return { merged: false, queued: true };
      const again = await this.#client.request<Pull>("GET", `/pulls/${request.id}`);
      if (!unmergeable(again, options.base) && again.mergeable_state !== "blocked") return this.#put(request, options);
      return { merged: false, reason: `GitHub did not turn on auto-merge: ${message}` };
    }
  }

  async stopAutoMerge(request: ChangeRequest): Promise<boolean> {
    const pull = await this.#client.request<Pull>("GET", `/pulls/${request.id}`);
    if (!pull.auto_merge) return false;
    await this.#client.graphql(DISABLE_AUTO_MERGE, { input: { pullRequestId: pull.node_id } });
    return true;
  }

  async recentMergedBases(limit: number): Promise<string[]> {
    const pulls = await this.#client.request<Pull[]>("GET", "/pulls?state=closed&sort=updated&direction=desc&per_page=100");
    return pulls.filter((p) => p.merged_at).slice(0, limit).map((p) => p.base.ref);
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
      body: `${request.body}\n<!-- conveyor-key: ${request.key} -->\n`,
    });
    return change(pull);
  }
}

/** Why GitHub would not merge the pull request into `base`, now or later; null when it might. */
function unmergeable(pull: Pull, base: string): string | null {
  if (pull.state !== "open" || pull.merged_at) return "the pull request is not open";
  if (pull.base.ref !== base) return `the pull request targets ${pull.base.ref}, not ${base}`;
  if (pull.mergeable == null) return "GitHub has not yet said whether the pull request has conflicts";
  if (!pull.mergeable || pull.mergeable_state === "dirty") return "the pull request has conflicts";
  if (UNMERGEABLE.has(pull.mergeable_state ?? "")) return `GitHub says the pull request is ${pull.mergeable_state}`;
  return null;
}

function change(pull: Pull): ChangeRequest {
  const body = (pull.body ?? "").replace(/\r\n/g, "\n");
  return {
    url: pull.html_url,
    id: String(pull.number),
    state: pull.merged_at ? "merged" : pull.state === "closed" ? "closed" : "open",
    ...(pull.head.sha && { headSha: pull.head.sha }),
    branch: pull.head.ref,
    base: pull.base.ref,
    title: pull.title,
    body: body.replace(OWN_KEY, "\n"),
    key: OWN_KEY.exec(body)?.[1] ?? "",
  };
}
