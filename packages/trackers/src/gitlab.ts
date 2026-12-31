// GitLab as ticket source and forge, the same two roles as GitHub's. Everything
// here runs on this computer: the token is sent to the GitLab server alone,
// never into a run's container, a command line, the journal or a post.
import { execFile } from "node:child_process";
import {
  type ChangeCommit, type ChangeRequest, type FailedCheck, type Forge, type ReviewForge, type ReviewThread, type TicketComment,
  type CommentReactions, type ErrorClass, type TicketSource, type TrackedTicket,
} from "@conveyor/kernel";
import { holdsMark, isConveyorCommand, isOwnText, OWN_KEY } from "./commands.ts";
import { updateMirror } from "./mirror.ts";
import { ticketNumber } from "./ticket-id.ts";

export interface GitLabOptions {
  /** The project's path, `group/name` or `group/subgroup/name`; the one project the token is used on. */
  repository: string;
  /** Where the project's tickets are, when not in `repository`: a ticket repository that several site projects may share. */
  ticketRepository?: string;
  /** The token, or a function that gives the current one, so that a renewed token is used without a restart. */
  token?: string | (() => string);
  /** The GitLab server. Not read from factory/, so that no definition can send the token elsewhere. */
  server?: string;
  /** What starts the project's ticket ids, such as RGS in RGS-12. Default: GL. Old GL-n ids are read either way. */
  prefix?: string;
  /** The prefix of the project's id under the other product name, so tickets stored with it are still found. */
  otherPrefix?: string;
}

export const DEFAULT_SERVER = "https://git.affinitybridge.com";
export const PROJECT_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
/** Developer and above. Anyone else who can comment must not reach an agent's prompt. */
const TRUSTED_LEVEL = 30;
/** Marks what Conveyor wrote, so that it is found again and never read as part of a ticket. */
const MARK = "<!-- conveyor-";
/** GitLab's refusal of a merge request whose branch was pushed a moment ago and is not visible to its API yet. */
const BRANCH_NOT_VISIBLE = JSON.stringify({ source_branch: ["does not exist"] });
/** How long, and how often, a merge waits while GitLab still works out whether a merge request can be merged. */
export const MERGE_STATUS_WAIT = { tries: 5, ms: 1000 };
const STATUS_PENDING = new Set(["checking", "unchecked", "preparing"]);
const STATUS_OK = new Set(["mergeable", "ci_must_pass", "ci_still_running"]);
const LABEL_COLOR = "#1d76db";
const LABEL_DESCRIPTION = "Conveyor starts a run on this issue";

export const gitlabIssueNumber = (id: string, prefix = "GL", other?: string): number | null =>
  ticketNumber(id, prefix, "GL") ?? (other ? ticketNumber(id, other) : null);

export class GitLabError extends Error {
  status: number;
  /** GitLab's own words, without the request they answer. */
  reason: string;
  /** Set when the error is known to pass by itself; the engine then tries the step again. */
  errorClass?: ErrorClass;
  constructor(message: string, status: number, reason = "") {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

interface Issue { iid: number; title: string; description: string | null; state: string; labels: string[]; web_url?: string }
const REACTION_BUMP_MS = 2000;
/** GitLab names a thumbs-up by its skin tone: `thumbsup`, or `thumbsup_tone1` to `thumbsup_tone5`. */
const THUMBS_UP = /^thumbsup(_tone[1-5])?$/;
interface Note {
  id?: number; body: string | null; system: boolean; author: { id: number; username?: string }; created_at?: string; updated_at?: string;
  resolvable?: boolean; resolved?: boolean; position?: { new_path?: string; new_line?: number | null };
}
interface Discussion { notes: Note[] }
interface Merge { iid: number; web_url: string; title: string; description: string | null; source_branch: string; target_branch: string; state?: string; sha?: string; has_conflicts?: boolean; detailed_merge_status?: string }

class Client {
  repository: string;
  #given: string | (() => string);
  #server: string;
  #trust = new Map<number, boolean>();

  constructor(options: GitLabOptions) {
    this.repository = options.repository;
    this.#given = options.token ?? "";
    this.#server = (options.server ?? DEFAULT_SERVER).replace(/\/+$/, "");
  }

  /** Without the line breaks a pasted token may carry. */
  get #token(): string { return (typeof this.#given === "function" ? this.#given() : this.#given).replace(/\s/g, ""); }

  get remote(): string { return `${this.#server}/${this.repository}.git`; }

  async problem(): Promise<string | null> {
    if (!PROJECT_PATH.test(this.repository)) return `"${this.repository}" is not a GitLab project path such as group/name`;
    if (!this.#token) return "CONVEYOR_GITLAB_TOKEN is not set";
    try {
      await this.project();
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }

  project(): Promise<{ default_branch: string }> {
    return this.request("GET", "");
  }

  /** `path` is below the project. */
  async request<T>(method: string, path: string, body?: unknown, root = "/projects"): Promise<T> {
    const where = root === "/projects" ? `${root}/${encodeURIComponent(this.repository)}${path}` : `${root}${path}`;
    const response = await fetch(`${this.#server}/api/v4${where}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/json",
        "private-token": this.#token,
        "user-agent": "conveyor",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) {
      let message = "";
      try {
        const parsed = JSON.parse(text) as { message?: unknown; error?: string };
        message = typeof parsed.message === "string" ? parsed.message : parsed.message ? JSON.stringify(parsed.message) : (parsed.error ?? "");
      } catch { /* not JSON */ }
      throw new GitLabError(`GitLab ${method} ${this.repository}${path}: ${response.status} ${message}`.trim(), response.status, message);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  /** A file added to the project's uploads, which a description or a note can show. */
  async upload(name: string, bytes: Buffer): Promise<{ url: string }> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)], { type: "image/png" }), name);
    const response = await fetch(`${this.#server}/api/v4/projects/${encodeURIComponent(this.repository)}/uploads`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000), headers: { "private-token": this.#token, "user-agent": "conveyor" }, body: form,
    });
    const text = await response.text();
    if (!response.ok) throw new GitLabError(`GitLab POST ${this.repository}/uploads: ${response.status}`, response.status, text.slice(0, 200));
    const url = (JSON.parse(text) as { url?: string }).url;
    if (typeof url !== "string" || !url.startsWith("/uploads/")) throw new GitLabError(`GitLab POST ${this.repository}/uploads: no upload address in the answer`, 502);
    return { url };
  }

  /** A plain-text answer, such as a job's trace. */
  async text(path: string): Promise<string> {
    const response = await fetch(`${this.#server}/api/v4/projects/${encodeURIComponent(this.repository)}${path}`, {
      redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "private-token": this.#token, "user-agent": "conveyor" },
    });
    if (!response.ok) throw new GitLabError(`GitLab GET ${this.repository}${path}: ${response.status}`, response.status);
    return response.text();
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

  /** Whether a user is a member of the project with at least developer access. */
  async trusted(userId: number): Promise<boolean> {
    const known = this.#trust.get(userId);
    if (known !== undefined) return known;
    let trusted = false;
    try {
      const member = await this.request<{ access_level: number }>("GET", `/members/all/${userId}`);
      trusted = member.access_level >= TRUSTED_LEVEL;
    } catch (error) {
      if ((error as GitLabError).status !== 404) throw error;
    }
    this.#trust.set(userId, trusted);
    return trusted;
  }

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
      GIT_CONFIG_KEY_0: `http.${new URL(this.remote, "file:///").href}.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${this.#token}`).toString("base64")}`,
    });
    return new Promise((resolve, reject) => {
      execFile("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => (error ? reject(new Error(`git ${args[0]} ${this.repository}: ${stderr.trim() || "failed"}`)) : resolve(stdout)));
    });
  }
}

export class GitLabTickets implements TicketSource {
  #client: Client;
  #prefix: string;
  #other: string | undefined;
  /** The GitLab server, which a ticket's `Repo:` line must name. */
  readonly server: string;
  /** Whether the tickets are in a ticket repository of their own, which other projects may share. */
  readonly shared: boolean;
  constructor(options: GitLabOptions) {
    this.#client = new Client({ ...options, repository: options.ticketRepository ?? options.repository });
    this.#prefix = options.prefix ?? "GL";
    this.#other = options.otherPrefix;
    this.server = (options.server ?? DEFAULT_SERVER).replace(/\/+$/, "");
    this.shared = options.ticketRepository !== undefined;
  }
  #number(id: string): number | null { return gitlabIssueNumber(id, this.#prefix, this.#other); }

  async reachable(): Promise<boolean> {
    return this.#client.project().then(() => true, (error) => {
      // What GitLab answers for a project the token was not given.
      if ((error as GitLabError).status === 404) return false;
      throw error;
    });
  }

  async ensureLabel(label: string): Promise<boolean> {
    try {
      // A label of a group above the project is found here too.
      await this.#client.request("GET", `/labels/${encodeURIComponent(label)}`);
      return false;
    } catch (error) {
      if ((error as GitLabError).status !== 404) throw error;
    }
    await this.#client.request("POST", "/labels", { name: label, color: LABEL_COLOR, description: LABEL_DESCRIPTION });
    return true;
  }

  async listReady(label: string): Promise<string[]> {
    const issues = await this.#client.list<Issue>(`/issues?state=opened&labels=${encodeURIComponent(label)}&order_by=created_at&sort=asc`);
    return issues.map((issue) => `${this.#prefix}-${issue.iid}`);
  }

  async get(id: string): Promise<TrackedTicket | null> {
    const iid = this.#number(id);
    if (iid === null) return null;
    let issue: Issue;
    try {
      issue = await this.#client.request<Issue>("GET", `/issues/${iid}`);
    } catch (error) {
      if ((error as GitLabError).status !== 404) throw error;
      // A token that lost the project also gets 404: the ticket is gone only if the project still answers.
      await this.#client.project();
      return null;
    }
    const notes = (await this.#client.list<Note>(`/issues/${iid}/notes?sort=asc&order_by=created_at`))
      .filter((n) => !n.system && !isOwnText(n.body ?? ""));
    const comments: string[] = [];
    for (const note of notes) if (!isConveyorCommand(note.body ?? "") && await this.#client.trusted(note.author.id)) comments.push(note.body ?? "");
    return {
      open: issue.state === "opened",
      ticket: { id, title: issue.title, body: issue.description ?? "", comments, labels: issue.labels, priority: 3 },
    };
  }

  async comment(id: string, body: string, key: string): Promise<void> {
    await post(this.#client, `/issues/${this.#number(id)}/notes`, body, key);
  }

  async posted(id: string, key: string): Promise<boolean> {
    return (await this.#client.list<Note>(`/issues/${this.#number(id)}/notes`)).some((n) => holdsMark(n.body ?? "", `comment: ${key}`));
  }

  async comments(id: string): Promise<TicketComment[]> {
    const path = `/issues/${this.#number(id)}/notes`;
    return notesOf(this.#client, path, await this.#client.list<Note>(`${path}?sort=asc&order_by=created_at`));
  }

  async reactions(id: string, key: string): Promise<CommentReactions | null> {
    const iid = this.#number(id);
    const own = (await this.#client.list<Note>(`/issues/${iid}/notes?sort=asc&order_by=created_at`)).find((n) => n.id !== undefined && holdsMark(n.body ?? "", `comment: ${key}`));
    if (!own) return null;
    const all = await this.#client.list<{ name: string; user?: { id: number } | null; created_at?: string }>(`/issues/${iid}/notes/${own.id}/award_emoji`);
    return {
      commentId: String(own.id), edited: editedAfter(own, all),
      thumbsUp: all.filter((r) => THUMBS_UP.test(r.name) && r.user && r.created_at).map((r) => ({ userId: String(r.user!.id), createdAt: Date.parse(r.created_at!) })),
    };
  }

  async labeledBy(id: string, label: string): Promise<{ userId: string; createdAt: number } | null> {
    const events = await this.#client.list<{ action: string; label?: { name: string } | null; user?: { id: number } | null; created_at?: string }>(`/issues/${this.#number(id)}/resource_label_events`);
    const added = events.filter((e) => e.action === "add" && e.label?.name === label && e.user && e.created_at)
      .map((e) => ({ userId: String(e.user!.id), createdAt: Date.parse(e.created_at!) })).sort((a, b) => a.createdAt - b.createdAt);
    return added.at(-1) ?? null;
  }

  async userId(login: string): Promise<string | null> {
    const found = await this.#client.request<{ id: number; username: string }[]>("GET", `?username=${encodeURIComponent(login)}`, undefined, "/users");
    const user = found.find((u) => u.username.toLowerCase() === login.toLowerCase());
    return user ? String(user.id) : null;
  }

  /** Replaces the issue's assignees with this one login. */
  async assign(id: string, login: string): Promise<void> {
    const user = await this.userId(login);
    if (user === null) throw new GitLabError(`GitLab has no user "${login}" to assign ${id} to`, 404);
    await this.#client.request("PUT", `/issues/${this.#number(id)}`, { assignee_ids: [Number(user)] });
  }

  upload(file: { name: string; bytes: Buffer }): Promise<{ url: string }> {
    return this.#client.upload(file.name, file.bytes);
  }

  async close(id: string): Promise<void> {
    await this.#client.request("PUT", `/issues/${this.#number(id)}`, { state_event: "close" });
  }

  async setLabels(id: string, change: { add: string[]; remove: string[] }): Promise<void> {
    if (!change.add.length && !change.remove.length) return;
    // One write: GitLab adds and removes together, and a label that is not there is no error.
    await this.#client.request("PUT", `/issues/${this.#number(id)}`, {
      add_labels: change.add.join(","),
      remove_labels: change.remove.join(","),
    });
  }
}

/**
 * Whether a note was changed by a person. GitLab sets a note's updated_at when someone reacts to it (seen on
 * git.affinitybridge.com: 65 ms after the reaction), so a note counts as edited only when it changed later than
 * its last reaction.
 */
function editedAfter(note: Note, awards: { created_at?: string }[]): boolean {
  const reactedAt = Math.max(0, ...awards.map((r) => Date.parse(r.created_at ?? "")).filter((t) => Number.isFinite(t)));
  return Date.parse(note.updated_at ?? "") > Math.max(Date.parse(note.created_at ?? ""), reactedAt) + REACTION_BUMP_MS;
}

/** The notes of people, as the tracker's own ids and times give them. `path` is the notes' own, below the project. */
async function notesOf(client: Client, path: string, notes: Note[]): Promise<TicketComment[]> {
  const out: TicketComment[] = [];
  for (const n of notes) {
    if (n.system || n.id === undefined || !n.created_at || isOwnText(n.body ?? "")) continue;
    // Only a note that changed after it was made can be edited; the others need no read of their reactions.
    const edited = n.updated_at !== n.created_at && editedAfter(n, await client.list<{ created_at?: string }>(`${path}/${n.id}/award_emoji`));
    out.push({ id: String(n.id), authorId: String(n.author.id), body: n.body ?? "", createdAt: Date.parse(n.created_at), edited });
  }
  return out;
}

async function post(client: Client, path: string, body: string, key: string): Promise<void> {
  const mark = `${MARK}comment: ${key} -->`;
  if ((await client.list<Note>(path)).some((n) => holdsMark(n.body ?? "", `comment: ${key}`))) return;
  await client.request("POST", path, { body: `${body}\n${mark}\n` });
}

export class GitLabForge implements Forge, ReviewForge {
  readonly noun = "merge request";
  #client: Client;
  constructor(options: GitLabOptions) { this.#client = new Client(options); }

  problem(): Promise<string | null> {
    return this.#client.problem();
  }

  /**
   * Makes `dir` a bare copy of the project's branches, or brings it up to
   * date. Runs take their base commit from it.
   */
  async mirror(dir: string): Promise<void> {
    const client = this.#client;
    await updateMirror(dir, {
      repository: client.repository, remote: client.remote, git: (cwd, ...args) => client.git(cwd, ...args),
      defaultBranch: async () => (await client.project()).default_branch,
    });
  }

  upload(file: { name: string; bytes: Buffer }): Promise<{ url: string }> {
    return this.#client.upload(file.name, file.bytes);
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
    const found = await this.#client.list<Discussion>(`/merge_requests/${request.id}/discussions`);
    const out: ReviewThread[] = [];
    for (const discussion of found) {
      const notes = discussion.notes.filter((n) => !n.system && !isOwnText(n.body ?? ""));
      if (!discussion.notes.some((n) => n.resolvable && !n.resolved)) continue;
      const said: ReviewThread["comments"] = [];
      for (const note of notes) {
        if (await this.#client.trusted(note.author.id)) said.push({ author: note.author.username ?? String(note.author.id), body: note.body ?? "" });
      }
      const place = notes.find((n) => n.position)?.position;
      if (said.length) out.push({ path: place?.new_path ?? null, line: place?.new_line ?? null, comments: said });
    }
    return out;
  }

  async failedChecks(request: ChangeRequest): Promise<FailedCheck[]> {
    const [newest] = await this.#client.request<{ id: number; status: string; sha: string }[]>("GET", `/merge_requests/${request.id}/pipelines`);
    if (!newest || newest.status !== "failed" || (request.headSha && newest.sha !== request.headSha)) return [];
    const jobs = await this.#client.request<{ id: number; name: string }[]>("GET", `/pipelines/${newest.id}/jobs?scope[]=failed&per_page=100`);
    const out: FailedCheck[] = [];
    for (const job of jobs) out.push({ name: job.name, log: await this.#client.text(`/jobs/${job.id}/trace`).catch(() => "") });
    return out;
  }

  async commits(request: ChangeRequest): Promise<ChangeCommit[]> {
    const all = await this.#client.list<{ id: string; author_email?: string }>(`/merge_requests/${request.id}/commits`);
    return all.map((c) => ({ sha: c.id, authorEmail: c.author_email ?? "" }));
  }

  async comments(request: ChangeRequest): Promise<TicketComment[]> {
    const path = `/merge_requests/${request.id}/notes`;
    return notesOf(this.#client, path, await this.#client.list<Note>(`${path}?sort=asc&order_by=created_at`));
  }

  async comment(request: ChangeRequest, body: string, key: string): Promise<void> {
    await post(this.#client, `/merge_requests/${request.id}/notes`, body, key);
  }

  /**
   * Only an open merge request into `base` with no conflicts is merged; while its pipeline still runs, GitLab merges it
   * when the pipeline succeeds. A refusal is told, never forced.
   */
  async merge(request: ChangeRequest, options: { base: string; method: "squash" | "merge"; headSha?: string }): Promise<{ merged: true } | { merged: false; reason: string }> {
    let merge = await this.#client.request<Merge>("GET", `/merge_requests/${request.id}`);
    for (let tries = 1; STATUS_PENDING.has(merge.detailed_merge_status ?? "") && merge.state === "opened" && tries < MERGE_STATUS_WAIT.tries; tries++) {
      await new Promise((resolve) => setTimeout(resolve, MERGE_STATUS_WAIT.ms));
      merge = await this.#client.request<Merge>("GET", `/merge_requests/${request.id}`);
    }
    if (merge.state !== "opened") return { merged: false, reason: "the merge request is not open" };
    if (merge.target_branch !== options.base) return { merged: false, reason: `the merge request targets ${merge.target_branch}, not ${options.base}` };
    if (merge.has_conflicts) return { merged: false, reason: "the merge request has conflicts" };
    const status = merge.detailed_merge_status ?? "";
    if (!STATUS_OK.has(status)) return { merged: false, reason: `GitLab says the merge request is ${status || "of unknown state"}` };
    try {
      await this.#client.request("PUT", `/merge_requests/${request.id}/merge`, {
        ...(options.headSha && { sha: options.headSha }), squash: options.method === "squash",
        ...(status === "ci_still_running" && { merge_when_pipeline_succeeds: true }),
      });
      return { merged: true };
    } catch (error) {
      if (error instanceof GitLabError && [401, 403, 405, 406, 409, 422].includes(error.status)) return { merged: false, reason: error.message };
      throw error;
    }
  }

  async recentMergedBases(limit: number): Promise<string[]> {
    const merges = await this.#client.request<Merge[]>("GET", `/merge_requests?state=merged&order_by=updated_at&sort=desc&per_page=${Math.min(limit, 100)}`);
    return merges.map((m) => m.target_branch);
  }

  async findChangeRequest(branch: string): Promise<ChangeRequest | null> {
    const [merge] = await this.#client.request<Merge[]>("GET", `/merge_requests?state=all&source_branch=${encodeURIComponent(branch)}&per_page=1`);
    return merge ? change(merge) : null;
  }

  /**
   * A refusal because the branch just pushed is not visible yet is a passing error, so the deliver step tries
   * again within its own `retries`; each try looks for the merge request before it opens one.
   */
  async openChangeRequest(request: Omit<ChangeRequest, "url" | "base"> & { base?: string }): Promise<ChangeRequest> {
    const merge = await this.#client.request<Merge>("POST", "/merge_requests", {
      title: request.title,
      source_branch: request.branch,
      target_branch: request.base ?? (await this.#client.project()).default_branch,
      description: `${request.body}\n<!-- conveyor-key: ${request.key} -->\n`,
      remove_source_branch: false,
    }).catch((error: unknown) => {
      if (error instanceof GitLabError && error.status === 400 && error.reason === BRANCH_NOT_VISIBLE) error.errorClass = "passing";
      throw error;
    });
    return change(merge);
  }
}

function change(merge: Merge): ChangeRequest {
  const body = (merge.description ?? "").replace(/\r\n/g, "\n");
  return {
    url: merge.web_url,
    id: String(merge.iid),
    state: merge.state === "merged" ? "merged" : merge.state === "closed" || merge.state === "locked" ? "closed" : "open",
    ...(merge.sha && { headSha: merge.sha }),
    branch: merge.source_branch,
    base: merge.target_branch,
    title: merge.title,
    body: body.replace(OWN_KEY, "\n"),
    key: OWN_KEY.exec(body)?.[1] ?? "",
  };
}
