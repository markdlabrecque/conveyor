// The step kinds later pieces implement. The kernel routes, records and times
// them; it holds no model, MCP or forge code.
import type { Workspace } from "./executor.ts";
import type { AgentDef, GateCommand, Json, McpLock, McpServer, Project, Schema, Service, Ticket, Usage } from "./types.ts";

export interface StepContext {
  runId: string;
  signal: AbortSignal;
  /** W3C trace context of this step's span. */
  traceparent: string;
  workspace: Workspace;
}

/** `png` is absent when the picture could not be attached; the label then says why. */
export interface AgentPicture { label: string; artifact: string; png?: Buffer }

export interface AgentBackend {
  /**
   * `servers` are those the agent's definition names, as the run pinned them, with the run's `lock`.
   * A rejection may carry `usage` and `transcript`, which are recorded like a result's.
   */
  run(request: StepContext & {
    agent: AgentDef; input: { [k: string]: Json }; schema: Schema; servers: McpServer[]; lock: McpLock | null;
    /** The gates the workflow runs on the agent's work, and the containers beside the run's own that they may use. */
    gates: GateCommand[]; services: Service[];
    /** Where the environment keeps installed packages, for an agent that can only read. */
    packages?: string[];
    /** Pictures the agent is shown with its prompt, each after its label. */
    pictures?: AgentPicture[];
    /** Set when an earlier try of this step reached a limit and its files are in the workspace: what stopped it, and the commit it began from. */
    continues?: { from: string; error: string };
  }):
    Promise<{ output: Json; usage: Usage; transcript?: string }>;
}

export interface McpTool { name: string; description?: string; inputSchema: Json; outputSchema?: Json }

/** A server held open for an agent, offering only its allowed tools. */
export interface McpSession {
  tools: McpTool[];
  call(tool: string, args: Json, signal: AbortSignal): Promise<Json>;
  close(): Promise<void>;
}

export interface McpCaller {
  /** How the live servers differ from the lock file, one line each; asked before a run is created. */
  check(servers: McpServer[], lock: McpLock | null): Promise<string[]>;
  /** Connects for an agent's use; refused when the live server differs from the lock. */
  open(request: { server: McpServer; lock: McpLock | null; signal: AbortSignal; traceparent: string }): Promise<McpSession>;
  /** `server` and `lock` are the run's pinned ones, not the working files. */
  call(request: StepContext & { server: McpServer; lock: McpLock | null; tool: string; args: Json }): Promise<{ output: Json }>;
}

export interface Delivery {
  url: string;
  branch: string;
  /** The change request's title and description, which the journal keeps. */
  text?: string;
  /** Set when a revised change request, as it was pushed, is over the project's size limit: what a person is told. */
  oversize?: string;
  /**
   * Set when the project opted in to merging: "merged into <branch>", "will merge into <branch> when its required checks
   * pass" when the forge merges it later, or "left open: <why>".
   */
  merged?: string;
}

export type DeliveryRequest = StepContext & {
  /** The same for every attempt of one delivery. */
  key: string;
  input: { [k: string]: Json };
  ticket: Ticket;
  project: Project;
  baseCommit: string;
  /** The commit to deliver, held in `workspace.repository`. */
  head: string;
  /** The bytes of a picture the run kept, by the artifact id its result names. */
  picture(artifact: string): Promise<Buffer>;
};

export interface Deliverer {
  /** Why this project cannot be delivered to; asked before a run is created. */
  check?(project: Project): Promise<string[]>;
  /** Why this ticket's change could not be delivered, or null; asked before a run is created. */
  refuses?(project: Project, ticket: Ticket): Promise<string | null>;
  /** Brings the copy of the project's repository up to date, for a project that runs from a copy. */
  refresh?(project: Project): Promise<void>;
  /** Looks up an earlier delivery, so that a resumed run never delivers twice. */
  find(request: DeliveryRequest): Promise<Delivery | null>;
  deliver(request: DeliveryRequest): Promise<Delivery>;
}

export interface ChangeRequest {
  url: string; branch: string; base: string; title: string; body: string; key: string;
  /** The forge's own number, when it has one. */
  id?: string;
  /** Absent means open. */
  state?: "open" | "merged" | "closed";
  /** The branch's newest commit, as the forge saw it. */
  headSha?: string;
}

/**
 * What a merge came to. `queued`: the forge's own auto-merge is on and the forge merges later, once what it requires has
 * passed. That is not merged: only the forge saying the change request is merged is.
 */
export type MergeResult = { merged: true } | { merged: false; queued: true } | { merged: false; reason: string };

/** Where a delivery goes: a repository that takes branches and holds change requests. */
export interface Forge {
  /** What this forge calls a change request; "pull request" when not set. */
  noun?: "pull request" | "merge request";
  pushBranch(push: { repository: string; commit: string; branch: string }): Promise<void>;
  findChangeRequest(branch: string): Promise<ChangeRequest | null>;
  openChangeRequest(request: Omit<ChangeRequest, "url" | "base"> & { base?: string }): Promise<ChangeRequest>;
  /** Fetches the branch into `repository` as refs/conveyor/tip and returns its commit; null when the forge has no such branch. */
  fetchBranch(repository: string, branch: string): Promise<string | null>;
  /** Puts a file into the project, so that a description or a comment can show it; absent for a forge that cannot. The url is as the forge writes it in text. */
  upload?(file: { name: string; bytes: Buffer }): Promise<{ url: string }>;
  /** The branches the newest merged change requests went into, newest first. A read; absent for a forge that holds none. */
  recentMergedBases?(limit: number): Promise<string[]>;
  /** Why a push that changes a file under .github/workflows would be refused, or null; absent for a forge with no such rule. */
  workflowsRefused?(): Promise<string | null>;
  /**
   * Merges the change request into `base` when the forge says it is open, targets `base` and has no conflicts; never
   * forced. `headSha` is the commit it must still end on. Absent for a forge that cannot merge.
   */
  merge?(change: ChangeRequest, options: { base: string; method: "squash" | "merge"; headSha?: string }): Promise<MergeResult>;
  /** Turns the forge's own auto-merge of the change request off when it is on; whether it was on. Absent for a forge without it. */
  stopAutoMerge?(change: ChangeRequest): Promise<boolean>;
}

/** What a person said about a change, as one thread of a review. Only trusted authors' words are here. */
export interface ReviewThread {
  path: string | null;
  line: number | null;
  comments: { author: string; body: string }[];
}

/** A check of the change request that failed, with the end of its log. */
export interface FailedCheck { name: string; log: string }

/** A commit of a change request. */
export interface ChangeCommit { sha: string; authorEmail: string }

/** What a forge with review, checks and comments gives beyond branches. */
export interface ReviewForge {
  /** Brings `dir`, a bare copy of the repository, up to date. */
  mirror(dir: string): Promise<void>;
  /** The threads still open, with only the words of authors who may write in a prompt. */
  threads(change: ChangeRequest): Promise<ReviewThread[]>;
  /** The checks of the branch's newest commit that failed. */
  failedChecks(change: ChangeRequest): Promise<FailedCheck[]>;
  commits(change: ChangeRequest): Promise<ChangeCommit[]>;
  /** The comments of people on the change request itself. Conveyor's own are left out. */
  comments(change: ChangeRequest): Promise<TicketComment[]>;
  /** Posts once: nothing is posted when a comment with this key is already there. */
  comment(change: ChangeRequest, body: string, key: string): Promise<void>;
}

/** A ticket as its tracker holds it now. */
export interface TrackedTicket {
  ticket: Ticket;
  open: boolean;
}

/** A comment a person wrote on a ticket, as its tracker holds it. */
export interface TicketComment {
  id: string;
  /** The tracker's own id of the author, never the name they sign with. */
  authorId: string;
  body: string;
  /** Milliseconds since the epoch; trackers keep whole seconds. */
  createdAt: number;
  /** The tracker says the comment was changed after it was written. */
  edited: boolean;
}

export interface CommentReactions {
  commentId: string;
  /** The tracker says the comment was changed after it was written. */
  edited: boolean;
  thumbsUp: { userId: string; createdAt: number }[];
}

/** Where tickets come from. Ids are the ids of the tickets it returns. */
export interface TicketSource {
  /** Whether the token was given this repository. Anything else that goes wrong is thrown. */
  reachable?(): Promise<boolean>;
  /** Makes the label when the tracker has none of this name; whether it did. */
  ensureLabel?(label: string): Promise<boolean>;
  /** The open tickets carrying this label. */
  listReady(label: string): Promise<string[]>;
  /** Null when the tracker no longer has the ticket. */
  get(id: string): Promise<TrackedTicket | null>;
  /** Posts once: nothing is posted when a comment with this key is already there. */
  comment(id: string, body: string, key: string): Promise<void>;
  /** Whether Conveyor's own comment with this key is already on the ticket. */
  posted?(id: string, key: string): Promise<boolean>;
  setLabels(id: string, change: { add: string[]; remove: string[] }): Promise<void>;
  /** The comments of people, oldest first. Conveyor's own and the tracker's system notes are left out. */
  comments?(id: string): Promise<TicketComment[]>;
  /** Conveyor's own comment posted with this key, and the thumbs-up on it: who, by tracker id, and when. Null when there is none. */
  reactions?(id: string, key: string): Promise<CommentReactions | null>;
  /** Who put this label on the ticket last, by tracker id, and when; null when the tracker holds no such event. */
  labeledBy?(id: string, label: string): Promise<{ userId: string; createdAt: number } | null>;
  /** The tracker's id of a login, or null when it has no such user. */
  userId?(login: string): Promise<string | null>;
  /** Closes the ticket. Nothing happens when it is already closed. */
  close?(id: string): Promise<void>;
  /** Makes this login the ticket's one assignee, in place of any others. */
  assign?(id: string, login: string): Promise<void>;
  /** A file added where the tickets are, which a comment on one can show. */
  upload?(file: { name: string; bytes: Buffer }): Promise<{ url: string }>;
}

export interface Backends { agent?: AgentBackend; mcp?: McpCaller; deliver?: Deliverer }
