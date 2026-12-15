// The step kinds later pieces implement. The kernel routes, records and times
// them; it holds no model, MCP or forge code.
import type { Workspace } from "./executor.ts";
import type { AgentDef, Json, McpLock, McpServer, Schema, Ticket, Usage } from "./types.ts";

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

export interface Delivery { url: string; branch: string }

export interface Deliverer {
  /** Looks up an earlier delivery, so that a resumed run never delivers twice. */
  find(key: string): Promise<Delivery | null>;
  deliver(request: StepContext & { key: string; input: { [k: string]: Json }; ticket: Ticket }): Promise<Delivery>;
}

export interface Backends { agent?: AgentBackend; mcp?: McpCaller; deliver?: Deliverer }
