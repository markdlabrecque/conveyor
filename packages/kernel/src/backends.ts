// The step kinds later pieces implement. The kernel routes, records and times
// them; it holds no model, MCP or forge code.
import type { Workspace } from "./executor.ts";
import type { AgentDef, Json, McpLock, McpServer, Project, Schema, Ticket, Usage } from "./types.ts";

export interface StepContext {
  runId: string;
  signal: AbortSignal;
  /** W3C trace context of this step's span. */
  traceparent: string;
  workspace: Workspace;
}

export interface AgentBackend {
  /**
   * `servers` are those the agent's definition names, as the run pinned them, with the run's `lock`.
   * A rejection may carry `usage` and `transcript`, which are recorded like a result's.
   */
  run(request: StepContext & { agent: AgentDef; input: { [k: string]: Json }; schema: Schema; servers: McpServer[]; lock: McpLock | null }):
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
};

export interface Deliverer {
  /** Why this project cannot be delivered to; asked before a run is created. */
  check?(project: Project): Promise<string[]>;
  /** Looks up an earlier delivery, so that a resumed run never delivers twice. */
  find(request: DeliveryRequest): Promise<Delivery | null>;
  deliver(request: DeliveryRequest): Promise<Delivery>;
}

export interface ChangeRequest { url: string; branch: string; base: string; title: string; body: string; key: string }

/** Where a delivery goes: a repository that takes branches and holds change requests. */
export interface Forge {
  pushBranch(push: { repository: string; commit: string; branch: string }): Promise<void>;
  findChangeRequest(branch: string): Promise<ChangeRequest | null>;
  openChangeRequest(request: Omit<ChangeRequest, "url" | "base"> & { base?: string }): Promise<ChangeRequest>;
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

/** Where tickets come from. Ids are the ids of the tickets it returns. */
export interface TicketSource {
  /** The open tickets carrying this label. */
  listReady(label: string): Promise<string[]>;
  /** Null when the tracker no longer has the ticket. */
  get(id: string): Promise<TrackedTicket | null>;
  /** Posts once: nothing is posted when a comment with this key is already there. */
  comment(id: string, body: string, key: string): Promise<void>;
  setLabels(id: string, change: { add: string[]; remove: string[] }): Promise<void>;
  /** The comments of people, oldest first. Foundry's own and the tracker's system notes are left out. */
  comments?(id: string): Promise<TicketComment[]>;
  /** The tracker's id of a login, or null when it has no such user. */
  userId?(login: string): Promise<string | null>;
}

export interface Backends { agent?: AgentBackend; mcp?: McpCaller; deliver?: Deliverer }
