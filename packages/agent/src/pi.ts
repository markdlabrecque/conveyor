// The agent step's second backend, opt-in per agent definition: Pi (`pi --mode rpc`) run with `docker exec` in the
// run's container, as Claude Code is. Claude models go through the captain's own extension, pi-claude-subscription,
// which starts the image's pinned Claude Code, so the plan token stays in the proxy and the same route serves both.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { StepError, VERSION, type AgentBackend, type Json, type McpCaller, type McpSession, type Usage } from "@conveyor/kernel";
import { PI_EXTENSION_DIR, PI_NODE_DIR, PI_VERSION, type ModelRoute, type SandboxWorkspace } from "@conveyor/sandbox";
import {
  closeMcp, LAST_ASK_TURNS, modelProblem, openMcp, prepare, runSession, SessionRecord, writeFile, type Ask, type Backend, type Reply,
} from "./session.ts";

/** The provider of the captain's extension, the only way a Claude setup token reaches Pi. */
export const PI_EXTENSION_PROVIDER = "pi-claude-subscription";
/** Pi's own Anthropic provider, which takes an API key and never a setup token. */
export const PI_ANTHROPIC_PROVIDER = "anthropic";
export const PI_PROVIDERS = [PI_EXTENSION_PROVIDER, PI_ANTHROPIC_PROVIDER] as const;
export type PiProvider = (typeof PI_PROVIDERS)[number];

export interface PiOptions {
  /** Needed by agents that name MCP servers. */
  mcp?: McpCaller;
  /** Which provider runs the model. The extension unless set. */
  provider?: PiProvider;
  /** Pi's thinking level, always set. Default medium. */
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  warn?: (message: string) => void;
  /** Waited past a usage limit's reset time before a parked run goes on. Default one minute. */
  resumeMarginMs?: number;
}

type Request = Parameters<AgentBackend["run"]>[0];
type Message = { [key: string]: any };

const PI = "/usr/local/bin/pi";
/** Pi's PATH: the image's own programs first, then Conveyor's node for the extension's tool server. */
const PI_PATH = `/usr/local/bin:/usr/bin:/bin:${PI_NODE_DIR}`;
/** The file the extension's tool server runs from, started as `node <file>`. */
const TOOL_SERVER = `${PI_EXTENSION_DIR}/src/mcp-schema-server.cjs`;
const STOP_SECONDS = 10;
const EXTENSION_FILE = new URL("../pi/conveyor-extension.mjs", import.meta.url);

/** Claude Code's tool names, as Pi names them. A tool with no entry is not run by Pi. */
export const PI_TOOLS: { [claude: string]: string } = { Read: "read", Edit: "edit", Write: "write", Bash: "bash", Grep: "grep", Glob: "find" };

/**
 * Whether this provider may carry this route's credential. A Claude setup token (the route's OAuth variable) goes
 * only through the captain's extension, never Pi's built-in anthropic provider or another extension; an API key
 * goes only through the built-in provider, since the extension cannot use one. Returns the problem, or null.
 */
export function providerProblem(provider: string, routeEnv: { [name: string]: string }): string | null {
  if (!(PI_PROVIDERS as readonly string[]).includes(provider)) return `Pi provider "${provider}" is not allowed; the providers are ${PI_PROVIDERS.join(" and ")}`;
  const token = "CLAUDE_CODE_OAUTH_TOKEN" in routeEnv;
  if (token && provider !== PI_EXTENSION_PROVIDER) return `a Claude setup token is allowed through Pi only with the ${PI_EXTENSION_PROVIDER} extension, not provider "${provider}"`;
  if (!token && provider === PI_EXTENSION_PROVIDER) return `the ${PI_EXTENSION_PROVIDER} extension runs on a Claude setup token and cannot use an API key`;
  return null;
}

/** An LF-only line splitter: a carriage return or U+2028 inside a JSON line is not a line end. */
export class Lines {
  #rest = "";
  push(chunk: string): string[] {
    const parts = (this.#rest + chunk).split("\n");
    this.#rest = parts.pop()!;
    return parts;
  }
}

interface Answer { status: number; headers: { [name: string]: string } }

/** What a Pi process reports into and calls out to. */
interface Host { record: SessionRecord; mcp: Map<string, McpSession>; signal: AbortSignal; model: string }

/** One Pi process, kept for the whole step so that its session is never reloaded. */
class Process {
  result: Json | undefined;
  answers: Answer[] = [];
  errors: string[] = [];
  stderr = "";
  /** The turn count at which the process is aborted, set by the caller per ask. */
  cap = 0;
  aborted = false;
  killed = false;
  /** Set when Pi answered from another model than the one asked for. */
  refused: string | null = null;
  #settle: (() => void) | null = null;
  #exited = false;
  readonly #child;
  readonly #pidFile: string;
  readonly #calls: Promise<void>[] = [];
  readonly #exit: Promise<number>;

  readonly #step: Host;
  readonly #workspace: SandboxWorkspace;

  constructor(step: Host, workspace: SandboxWorkspace, args: string[], env: { [name: string]: string }, dir: string, deadline: number) {
    this.#step = step;
    this.#workspace = workspace;
    const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    this.#pidFile = `${dir}/pid`;
    this.#child = workspace.spawn(["sh", "-c", 'echo $$ > "$1"; shift; exec "$@"', "sh", this.#pidFile, "timeout", "--signal=TERM", `--kill-after=${STOP_SECONDS}`, String(seconds), ...args], env);
    const lines = new Lines();
    this.#child.stdin.on("error", () => {});
    this.#child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4000);
      for (const line of String(chunk).split("\n")) {
        if (!line.startsWith("CONVEYOR_RESPONSE ")) continue;
        try {
          this.#answered(JSON.parse(line.slice("CONVEYOR_RESPONSE ".length)));
        } catch {}
      }
    });
    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => {
      for (const line of lines.push(chunk)) this.#line(line);
    });
    this.#exit = new Promise((resolve, reject) => {
      this.#child.on("error", reject);
      this.#child.on("close", (code) => {
        this.#exited = true;
        this.#settle?.();
        resolve(code ?? 128);
      });
    });
    step.signal.addEventListener("abort", () => this.stop(), { once: true });
  }

  get exited(): boolean {
    return this.#exited;
  }

  send(message: Message): void {
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** Asks Pi to stop what it is doing; its process goes on, so that the same session can be asked again. */
  abort(): void {
    this.aborted = true;
    this.send({ type: "abort" });
  }

  /** Ends the process: TERM, and KILL if it does not go. Only then does Pi stop, whatever it is doing. */
  stop(): void {
    if (this.killed) return;
    this.killed = true;
    this.#workspace.spawn(["sh", "-c", 'kill -TERM "$(cat "$1")"', "sh", this.#pidFile]).on("error", () => {});
    setTimeout(() => this.#child.kill("SIGKILL"), STOP_SECONDS * 1000).unref();
  }

  /** Waits until Pi will not go on by itself, or has ended. */
  async settled(): Promise<void> {
    if (this.#exited) return;
    await new Promise<void>((resolve) => (this.#settle = resolve));
    await Promise.all(this.#calls);
  }

  async close(): Promise<number> {
    this.#child.stdin.end();
    setTimeout(() => this.stop(), STOP_SECONDS * 1000).unref();
    const code = await this.#exit;
    this.#child.kill("SIGKILL");
    return code;
  }

  #answered(answer: Answer): void {
    this.answers.push(answer);
    this.#step.record.transcript.push(JSON.stringify({ type: "conveyor.response", ...answer }));
    // A 400 ends the step now: nothing is sent again, whatever Pi would do next.
    if (answer.status === 400) this.stop();
  }

  #line(line: string): void {
    let message: Message;
    try {
      message = JSON.parse(line);
    } catch {
      return void this.#step.record.transcript.push(line);
    }
    if (message.type === "extension_ui_request" && message.method === "input" && message.title === "conveyor-mcp") {
      return void this.#calls.push(this.#relay(message));
    }
    // A picture is kept as an artifact by name; its bytes are not repeated in the transcript.
    if (message.type !== "message_update" && message.type !== "tool_execution_update") this.#step.record.transcript.push(line.replace(/"data":"[A-Za-z0-9+/=]{200,}"/g, '"data":"[picture]"'));
    if (message.type === "message_end" && message.message?.role === "assistant") {
      const { usage, errorMessage, stopReason, model } = message.message;
      const record = this.#step.record;
      if (usage) {
        record.inputTokens += (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
        record.outputTokens += usage.output ?? 0;
        record.costUsd += usage.cost?.total ?? 0;
      }
      if (model && model !== this.#step.model) {
        this.refused ??= modelProblem("Pi", this.#step.model, model);
        return this.stop();
      }
      // A request that Conveyor's own abort cut off is not an error, and not a turn.
      if (stopReason === "aborted") return;
      if (stopReason === "error" || errorMessage) this.errors.push(String(errorMessage ?? "the model's service answered with an error"));
      else record.turns++;
    } else if (message.type === "tool_execution_end" && message.toolName === "StructuredOutput" && !message.isError) {
      this.result = message.result?.details;
    } else if (message.type === "turn_end") {
      if (this.result === undefined && !this.aborted && this.#step.record.turns >= this.cap) this.abort();
    } else if (message.type === "agent_settled") {
      this.#settle?.();
    }
  }

  /** The agent calls an MCP tool; the server is on this computer. */
  async #relay(message: Message): Promise<void> {
    const reply = (body: Message) => this.send({ type: "extension_ui_response", id: message.id, value: JSON.stringify(body) });
    try {
      const { server, tool, args } = JSON.parse(message.placeholder);
      const session = this.#step.mcp.get(server);
      if (!session) return reply({ error: `no MCP server ${server}` });
      const result = (await session.call(tool, args ?? {}, this.#step.signal)) as Message;
      if (result?.isError) return reply({ error: JSON.stringify(result.content ?? result) });
      reply({ content: Array.isArray(result?.content) ? result.content : [{ type: "text", text: JSON.stringify(result) }] });
    } catch (error) {
      reply({ error: (error as Error).message });
    }
  }
}

function pictures(request: Request): { prompt: string; images: Message[] } {
  const images: Message[] = [];
  const labels = (request.pictures ?? []).map(({ label, png }) => {
    if (png) images.push({ type: "image", data: png.toString("base64"), mimeType: "image/png" });
    return png ? `${label} (picture ${images.length})` : label;
  });
  return { prompt: labels.join("\n"), images };
}

/** Pi as a session backend: one rpc process for the whole step, its turns counted here, its minutes ended by an abort. */
class PiBackend implements Backend {
  record: SessionRecord;
  proc: Process | undefined;
  #timer: NodeJS.Timeout | undefined;
  readonly #start: (deadline: number) => Process;
  readonly #request: Request;

  constructor(request: Request, record: SessionRecord, start: (deadline: number) => Process) {
    this.#request = request;
    this.record = record;
    this.#start = start;
  }

  async ask(text: string, { first, lastAsk, deadline }: Ask): Promise<Reply> {
    const limits = this.#request.agent.limits!;
    if (!this.proc) {
      this.proc = this.#start(deadline);
      const proc = this.proc;
      this.#timer = setTimeout(() => proc.abort(), Math.max(0, deadline - Date.now()));
    }
    const proc = this.proc;
    const { prompt: labels, images } = first ? pictures(this.#request) : { prompt: "", images: [] };
    proc.cap = lastAsk ? limits.turns + LAST_ASK_TURNS : limits.turns;
    proc.aborted = false;
    proc.result = undefined;
    proc.errors = [];
    const before = proc.answers.length;
    proc.send({ type: "prompt", message: labels ? `${text}\n\n${labels}` : text, ...(images.length && { images }) });
    await proc.settled();
    if (proc.refused) return { kind: "refused", reason: proc.refused };
    const failed = proc.answers.slice(before).find((answer) => answer.status >= 400);
    if (failed) {
      return { kind: "failed", reason: `the model's service answered ${failed.status}${proc.errors[0] ? `: ${proc.errors[0]}` : ""}`, status: failed.status, headers: failed.headers };
    }
    if (Date.now() >= deadline - 1000) return { kind: "timeout" };
    if (proc.exited && proc.result === undefined) return { kind: "ended", reason: proc.errors[0] ?? `Pi ended without a result: ${proc.stderr.trim()}` };
    // Pi refuses a result that does not match the schema and stops when the same refusal repeats: that is an invalid result.
    if (proc.errors.length && proc.result === undefined) {
      const error = proc.errors[0]!;
      return /StructuredOutput failed \d+ times/.test(error) ? { kind: "invalid", problem: error } : { kind: "failed", reason: error };
    }
    if (proc.result !== undefined) return { kind: "output", value: proc.result };
    if (proc.aborted) return { kind: "turns" };
    return { kind: "invalid", problem: "no result was returned through StructuredOutput" };
  }

  async close(): Promise<void> {
    clearTimeout(this.#timer);
    await this.proc?.close().catch(() => {});
  }
}

export class PiAgent implements AgentBackend {
  #options: PiOptions;

  constructor(options: PiOptions = {}) {
    this.#options = options;
  }

  async run(request: Request): Promise<{ output: Json; usage: Usage; transcript: string }> {
    const { agent, schema, signal, traceparent } = request;
    const { workspace, limits, prompt, system, files } = await prepare(request);
    const provider = this.#options.provider ?? PI_EXTENSION_PROVIDER;
    const unknownTool = agent.tools.find((tool) => !PI_TOOLS[tool]);
    if (unknownTool) throw new StepError(`Pi has no tool for "${unknownTool}", which agent "${agent.name}" names`, "refused");

    const mcp = new Map<string, McpSession>();
    const dir = `/tmp/conveyor-pi-${randomBytes(8).toString("hex")}`;
    let route: ModelRoute | undefined;
    let backend: PiBackend | undefined;
    try {
      await openMcp(request, this.#options.mcp, mcp);
      route = await workspace.openModelRoute();
      // Before anything that costs: the credential must be one this provider may carry.
      const problem = providerProblem(provider, route.env);
      if (problem) throw new StepError(problem, "refused");
      // Also before anything that costs: without a node that can load it, the extension's tool server never starts
      // and every request goes out with no tools, so the step could not read, edit or answer.
      if (provider === PI_EXTENSION_PROVIDER) {
        const node = await request.workspace.run(`PATH=${PI_PATH} node --check ${TOOL_SERVER}`, signal);
        if (node.exitCode !== 0) throw new StepError(`Pi's tools need a node in the image that can run ${TOOL_SERVER}, and there is none: ${node.output.trim()}`, "refused");
      }
      // Everything Pi and the extension write lives under this folder: HOME, the temp folder, Pi's and Claude Code's own.
      const made = await request.workspace.run(`mkdir -m 700 ${dir} ${dir}/home ${dir}/tmp ${dir}/pi ${dir}/sessions ${dir}/claude`, signal);
      if (made.exitCode !== 0) throw new Error(`could not make the agent's folder: ${made.output}`);
      const tools = [...mcp.entries()].flatMap(([server, session]) => session.tools.map((tool) => ({
        server, tool: tool.name, name: `mcp__${server}__${tool.name}`, description: tool.description, inputSchema: tool.inputSchema,
      })));
      await writeFile(workspace, `${dir}/config.json`, JSON.stringify({ schema, tools }));
      await writeFile(workspace, `${dir}/conveyor-extension.mjs`, await readFileText());
      // Pi's own retry is off: the engine's retries are journaled and fixed.
      await writeFile(workspace, `${dir}/pi/settings.json`, JSON.stringify({ retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } } }));
      if (system) await writeFile(workspace, `${dir}/instructions.md`, system);

      const names = [...agent.tools.map((t) => PI_TOOLS[t]!), "StructuredOutput", ...tools.map((t) => t.name)];
      const args = [
        PI, "--mode", "rpc", "--agent-dir", `${dir}/pi`, "--session-dir", `${dir}/sessions`, "--model", `${provider}/${agent.model}`, "--thinking", this.#options.thinking ?? "medium",
        // Nothing found on its own: no extensions, skills, templates, themes, context files, project files or built-in MCP, and no network.
        "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve", "--no-mcp", "--offline",
        ...(provider === PI_EXTENSION_PROVIDER ? ["--extension", `${PI_EXTENSION_DIR}/index.ts`] : []),
        "--extension", `${dir}/conveyor-extension.mjs`,
        "--tools", names.join(","),
        ...(system ? ["--append-system-prompt", `${dir}/instructions.md`] : []),
      ];
      const env = {
        ...route.env, HOME: `${dir}/home`, TMPDIR: `${dir}/tmp`, CLAUDE_CONFIG_DIR: `${dir}/claude`, CONVEYOR_PI_CONFIG: `${dir}/config.json`, PI_OFFLINE: "1",
        CLAUDE_AGENT_SDK_CLIENT_APP: `conveyor/${VERSION}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
        PATH: PI_PATH,
      };
      const record = new SessionRecord(route.env);
      record.transcript.push(JSON.stringify({
        type: "conveyor.step", backend: "pi", agentVersion: PI_VERSION, provider, model: agent.model, thinking: this.#options.thinking ?? "medium", tools: names, mcp: agent.mcp,
        limits: agent.limits, traceparent, instructions: files, system, prompt, schema,
        ...(request.pictures && { pictures: request.pictures.map(({ label, artifact }) => ({ label, artifact })) }),
      }));
      const host = { record, mcp, signal, model: agent.model };
      backend = new PiBackend(request, record, (deadline) => new Process(host, workspace, args, env, dir, deadline));
      const output = await runSession(backend, {
        prompt, limits, ...(agent.atTurnLimit && { atTurnLimit: agent.atTurnLimit }), schema, signal,
        margin: this.#options.resumeMarginMs ?? 60_000, deadline: Date.now() + limits.minutes * 60_000,
      });
      return { output, usage: record.usage, transcript: record.text };
    } finally {
      await backend?.close();
      if (route) {
        await route.close();
        // Whatever the extension left in its home, temp and config folders goes with the step's own folder.
        await request.workspace.run(`rm -rf ${dir}`, AbortSignal.timeout(30_000)).catch(() => {});
      }
      await closeMcp(mcp);
    }
  }
}

const readFileText = () => readFile(EXTENSION_FILE, "utf8");
