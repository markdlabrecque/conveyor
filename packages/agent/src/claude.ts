// The agent step's first backend: unmodified Claude Code, run headless with
// `docker exec` in the run's container. It talks to it over stream-json, which
// also carries the calls to the agent's MCP servers, so those stay on this
// computer. The model is reached through the run's proxy, which adds the
// credential.
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import type { AgentBackend, Json, McpCaller, McpSession, Usage } from "@conveyor/kernel";
import type { ModelRoute, SandboxWorkspace } from "@conveyor/sandbox";
import { closeMcp, modelProblem, openMcp, prepare, runSession, SessionRecord, writeFile, type Ask, type Backend, type Reply } from "./session.ts";

export interface ClaudeCodeOptions {
  /** Needed by agents that name MCP servers. */
  mcp?: McpCaller;
  /** Where Claude Code's own telemetry is sent on to; it is off without one. */
  otlpEndpoint?: string;
  warn?: (message: string) => void;
  /** Waited past a usage limit's reset time before a parked run goes on. Default one minute. */
  resumeMarginMs?: number;
}

type Request = Parameters<AgentBackend["run"]>[0];
type Message = { [key: string]: any };

const CLAUDE = "/usr/local/bin/claude";
/** How long Claude Code is given to report after being interrupted, before it is killed. */
const STOP_SECONDS = 10;

/** Keeps Claude Code to what the definition says: one model, one attempt at a valid result, nothing found on its own. */
export const FIXED_ENV = {
  // One invalid result ends the invocation; the backend's one repair is the only other try.
  MAX_STRUCTURED_OUTPUT_RETRIES: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1",
  DISABLE_AUTOUPDATER: "1",
  // Claude Code's own retries of a 429 or 529 back off to 40 seconds each and, left alone, spend the step's minutes
  // before any result is reported. One quick retry here; the engine's retries are journaled and fixed.
  CLAUDE_CODE_MAX_RETRIES: "1",
};


/** What one invocation of `claude` left. */
interface Invocation {
  result: Message | null;
  timedOut: boolean;
  stderr: string;
  /** Set when the invocation was stopped because it did not run as defined. */
  refused: string | null;
}

/** Claude Code as a session backend: each ask is one `claude` invocation, resumed in the same session. */
class ClaudeBackend implements Backend {
  record: SessionRecord;
  turns = new Set<string>();
  session: string | null = null;
  /**
   * Set when a response that called no tool was followed by another: Claude
   * Code asks once by itself for the result a text answer left out, and that
   * is the step's one repair.
   */
  #reminded = false;
  /** When the subscription's limit lifts, in seconds, as Claude Code reported it with the limit. */
  limitResetsAt: number | null = null;
  readonly request: Request;
  readonly workspace: SandboxWorkspace;
  readonly env: { [name: string]: string };
  readonly mcp: Map<string, McpSession>;
  readonly dir: string;
  readonly systemFile: string | null;

  constructor(request: Request, record: SessionRecord, env: { [name: string]: string }, mcp: Map<string, McpSession>, dir: string, systemFile: string | null) {
    this.request = request;
    this.record = record;
    this.workspace = request.workspace as SandboxWorkspace;
    this.env = env;
    this.mcp = mcp;
    this.dir = dir;
    this.systemFile = systemFile;
  }

  reminded = () => this.#reminded;

  async ask(message: string, { first, turnsLeft, deadline }: Ask): Promise<Reply> {
    const run = await this.invoke(first ? withPictures(message, this.request.pictures ?? []) : message, turnsLeft, deadline);
    const { result } = run;
    if (run.refused) return { kind: "refused", reason: run.refused };
    if (run.timedOut) return { kind: "timeout" };
    if (!result) return { kind: "ended", reason: `Claude Code ended without a result: ${run.stderr.trim()}` };
    if (result.subtype === "error_max_turns") return { kind: "turns" };
    if (result.subtype === "error_max_structured_output_retries") {
      return { kind: "invalid", problem: String(result.errors?.[0] ?? "it did not match the schema").replace(/^.*?last StructuredOutput error: /, "") };
    }
    if (result.subtype !== "success" || result.is_error) {
      // Claude Code names an API error by its status, and a subscription's limit by its kind and reset time.
      const status = Number(result.api_error_status);
      const resetsAt = Number(this.limitResetsAt ?? result.api_error_params?.rate_limit_info?.resetsAt);
      return {
        kind: "failed", reason: `Claude Code failed: ${result.result ?? result.errors?.join("; ") ?? result.subtype}`,
        ...(Number.isFinite(status) && status > 0 && { status }),
        ...(result.api_error === "usage_limit_reached" && { usageLimit: true, ...(Number.isFinite(resetsAt) && { resetsAt }) }),
      };
    }
    if (result.structured_output === undefined) return { kind: "invalid", problem: "no result was returned through StructuredOutput" };
    return { kind: "output", value: result.structured_output };
  }

  async invoke(prompt: string | Message[], turns: number, deadline: number): Promise<Invocation> {
    const { agent, schema, signal } = this.request;
    const systemFile = this.systemFile;
    const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    const servers = Object.fromEntries([...this.mcp.keys()].map((name) => [name, { type: "sdk", name }]));
    const args = [
      CLAUDE, "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--model", agent.model, "--json-schema", JSON.stringify(schema),
      // No settings, hooks, instruction files or MCP servers from the repository or the home folder.
      "--setting-sources=", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: servers }),
      "--disable-slash-commands", "--tools", agent.tools.join(","),
      // The container is the boundary: a tool the definition names is used without asking.
      "--permission-mode", "bypassPermissions", "--permission-prompts", "none",
      // --max-turns is not in the help of 2.1.347; the journeys check that it holds.
      "--max-turns", String(turns),
      ...(systemFile ? ["--append-system-prompt-file", systemFile] : []),
      ...(this.session ? ["--resume", this.session] : []),
    ];
    const pidFile = `${this.dir}/pid`;
    // Interrupted, not terminated: only then does Claude Code still report what it used.
    const child = this.workspace.spawn([
      "sh", "-c", 'echo $$ > "$1"; shift; exec "$@"', "sh", pidFile,
      "timeout", "--signal=INT", `--kill-after=${STOP_SECONDS}`, String(seconds), ...args,
    ], this.env);
    const started = Date.now();

    let result: Message | null = null;
    let refused: string | null = null;
    let stderr = "";
    /** Tokens of the responses seen, for an invocation that is killed before it reports. */
    const seen = new Map<string, Message>();
    /** Whether each response, in order, called a tool; one response arrives a block at a time. */
    const called = new Map<string, boolean>();
    let kill: NodeJS.Timeout | undefined;
    const interrupt = () => {
      if (kill) return;
      this.workspace.spawn(["sh", "-c", 'kill -INT "$(cat "$1")"', "sh", pidFile]).on("error", () => {});
      kill = setTimeout(() => child.kill("SIGKILL"), STOP_SECONDS * 1000);
    };
    const refuse = (reason: string) => {
      refused ??= reason;
      interrupt();
    };
    signal.addEventListener("abort", interrupt, { once: true });

    const send = (message: Message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const calls: Promise<void>[] = [];
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-4000)));
    const exit = new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 128));
    });
    const lines = createInterface({ input: child.stdout });
    const read = new Promise<void>((resolve) => lines.on("close", resolve));
    lines.on("line", (line) => {
      let message: Message;
      try {
        message = JSON.parse(line);
      } catch {
        return void this.record.transcript.push(line);
      }
      if (message.type === "control_request") return void calls.push(this.#answer(message, send));
      if (message.type === "control_response" || message.type === "keep_alive") return;
      this.record.transcript.push(line);
      const info = message.rate_limit_info ?? message.api_error_params?.rate_limit_info;
      if (info?.status === "rejected" && Number.isFinite(Number(info.resetsAt))) this.limitResetsAt = Number(info.resetsAt);
      if (message.type === "system" && message.subtype === "init") {
        this.session = message.session_id;
        const missing = agent.tools.filter((tool) => !message.tools.includes(tool));
        const down = (message.mcp_servers as Message[]).filter((s) => s.status !== "connected").map((s) => s.name);
        if (message.model !== agent.model) refuse(modelProblem("Claude Code", agent.model, message.model));
        else if (missing.length) refuse(`Claude Code has no tool ${missing.map((t) => `"${t}"`).join(", ")}`);
        else if (down.length) refuse(`Claude Code could not connect MCP server ${down.join(", ")}`);
      } else if (message.type === "assistant" && message.message?.model !== "<synthetic>") {
        this.turns.add(message.message.id);
        this.record.turns = this.turns.size;
        if (!message.parent_tool_use_id) {
          const uses = (message.message.content as Message[]).some((block) => block.type === "tool_use");
          called.set(message.message.id, uses || called.get(message.message.id) === true);
        }
        seen.set(message.message.id, message.message.usage ?? {});
      } else if (message.type === "result") {
        result = message;
        child.stdin.end();
      }
    });

    send({ type: "control_request", request_id: "conveyor-init", request: { subtype: "initialize" } });
    send({ type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null, session_id: this.session ?? "" });

    let code: number;
    try {
      signal.throwIfAborted();
      code = await exit;
      await read;
      await Promise.all(calls);
    } finally {
      signal.removeEventListener("abort", interrupt);
      clearTimeout(kill);
      child.kill("SIGKILL");
    }
    this.#count(result, seen);
    this.#reminded ||= [...called.values()].slice(0, -1).includes(false);
    // 124 is `timeout` saying it interrupted; a kill after that reads 137.
    const timedOut = code === 124 || (code === 137 && Date.now() - started >= seconds * 1000);
    return { result, timedOut, stderr, refused };
  }

  /** A report's cost and model totals cover the whole session, resumed invocations included. */
  #count(result: Message | null, seen: Map<string, Message>): void {
    const models = Object.values((result?.modelUsage ?? {}) as { [model: string]: Message });
    if (result && models.length) {
      const sum = (...keys: string[]) => models.reduce((n, m) => n + keys.reduce((k, key) => k + (m[key] ?? 0), 0), 0);
      this.record.costUsd = result.total_cost_usd;
      this.record.inputTokens = sum("inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens");
      this.record.outputTokens = sum("outputTokens");
      return;
    }
    for (const usage of seen.values()) {
      this.record.inputTokens += (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      this.record.outputTokens += usage.output_tokens ?? 0;
    }
  }

  /** Claude Code asks for an MCP message to be delivered to a server this process holds. */
  async #answer(message: Message, send: (m: Message) => void): Promise<void> {
    const reply = (response: Message) => send({ type: "control_response", response });
    const request_id = message.request_id;
    const { subtype, server_name, message: rpc } = message.request ?? {};
    const server = subtype === "mcp_message" ? this.mcp.get(server_name) : undefined;
    if (!server) return void reply({ subtype: "error", request_id, error: "not supported" });
    let body: Message;
    try {
      let result: unknown = {};
      if (rpc.method === "initialize") {
        result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: server_name, version: "1" } };
      } else if (rpc.method === "tools/list") {
        result = { tools: server.tools };
      } else if (rpc.method === "tools/call") {
        result = await server.call(rpc.params.name, rpc.params.arguments ?? {}, this.request.signal);
      }
      body = { result };
    } catch (error) {
      body = { error: { code: -32000, message: (error as Error).message } };
    }
    reply({ subtype: "success", request_id, response: { mcp_response: { jsonrpc: "2.0", id: rpc.id ?? 0, ...body } } });
  }
}

/** The first message: the prompt, then each picture after the line that says what it shows. */
function withPictures(prompt: string, pictures: NonNullable<Request["pictures"]>): string | Message[] {
  if (!pictures.length) return prompt;
  return [
    { type: "text", text: prompt },
    ...pictures.flatMap(({ label, png }) => [
      { type: "text", text: label },
      ...(png ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } }] : []),
    ]),
  ];
}

export class ClaudeCode implements AgentBackend {
  #options: ClaudeCodeOptions;

  constructor(options: ClaudeCodeOptions = {}) {
    this.#options = options;
  }

  async run(request: Request): Promise<{ output: Json; usage: Usage; transcript: string }> {
    const { agent, schema, signal, traceparent, runId } = request;
    const { workspace, limits, prompt, system, files } = await prepare(request);
    const mcp = new Map<string, McpSession>();
    const dir = `/tmp/conveyor-agent-${randomBytes(8).toString("hex")}`;
    let route: ModelRoute | undefined;
    try {
      await openMcp(request, this.#options.mcp, mcp);
      // Its own config folder, empty, so that no step sees an earlier one's sessions.
      const made = await request.workspace.run(`mkdir -m 700 ${dir}`, signal);
      if (made.exitCode !== 0) throw new Error(`could not make the agent's folder: ${made.output}`);
      const systemFile = system ? `${dir}/instructions.md` : null;
      if (systemFile) await writeFile(workspace, systemFile, system);

      route = await workspace.openModelRoute();
      const env = { ...FIXED_ENV, ...route.env, CLAUDE_CONFIG_DIR: dir, ...this.#telemetry(route, traceparent, runId) };
      const record = new SessionRecord(route.env);
      const deadline = Date.now() + limits.minutes * 60_000;
      record.transcript.push(JSON.stringify({
        type: "conveyor.step", model: agent.model, tools: agent.tools, mcp: agent.mcp, limits: agent.limits,
        traceparent, instructions: files, system, prompt, schema,
        // What was attached, by name and artifact: the bytes are kept there.
        ...(request.pictures && { pictures: request.pictures.map(({ label, artifact }) => ({ label, artifact })) }),
      }));
      const backend = new ClaudeBackend(request, record, env, mcp, dir, systemFile);
      const output = await runSession(backend, {
        prompt, limits, ...(agent.atTurnLimit && { atTurnLimit: agent.atTurnLimit }), schema, signal, margin: this.#options.resumeMarginMs ?? 60_000, deadline,
      });
      return { output, usage: record.usage, transcript: record.text };
    } finally {
      if (route) {
        await this.#forward(route);
        await route.close();
        await request.workspace.run(`rm -rf ${dir}`, AbortSignal.timeout(30_000)).catch(() => {});
      }
      await closeMcp(mcp);
    }
  }

  /** Claude Code's telemetry goes to the run's proxy, which holds it for this process. */
  #telemetry(route: ModelRoute, traceparent: string, runId: string): { [name: string]: string } {
    if (!this.#options.otlpEndpoint) return {};
    const token = route.env.CLAUDE_CODE_OAUTH_TOKEN ?? route.env.ANTHROPIC_API_KEY!;
    return {
      TRACEPARENT: traceparent,
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_ENDPOINT: route.env.ANTHROPIC_BASE_URL!,
      OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${token}`,
      OTEL_RESOURCE_ATTRIBUTES: `conveyor.run.id=${runId}`,
    };
  }

  async #forward(route: ModelRoute): Promise<void> {
    const endpoint = this.#options.otlpEndpoint;
    if (!endpoint) return;
    try {
      for (const post of await route.telemetry()) {
        const response = await fetch(`${endpoint.replace(/\/+$/, "")}${post.path}`, {
          method: "POST", headers: { "content-type": post.type }, body: new Uint8Array(post.body), signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`the collector answered ${response.status}`);
      }
    } catch (error) {
      this.#options.warn?.(`the agent's telemetry was not sent on: ${(error as Error).message}`);
    }
  }
}
