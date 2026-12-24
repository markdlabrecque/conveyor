// The agent step's second backend, opt-in per agent definition: Pi (`pi --mode rpc`) run with `docker exec` in the
// run's container, as Claude Code is. Claude models go through the captain's own extension, pi-claude-subscription,
// which starts the image's pinned Claude Code, so the plan token stays in the proxy and the same route serves both.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  classify, mismatch, StepError, VERSION, type AgentBackend, type ChangeLimits, type ChangeSize, type ErrorClass, type Json, type McpCaller, type McpSession, type Schema, type Usage,
} from "@conveyor/kernel";
import { PI_EXTENSION_DIR, PI_NODE_DIR, PI_VERSION, type ModelRoute, type SandboxWorkspace } from "@conveyor/sandbox";
import { allowance, checks, goingOn, instructions, readOnlyChecks, renderPrompt, sizeLimit, turnLimit } from "./prompt.ts";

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
/** The turns of the one ask at an agent's turn limit. */
const LAST_ASK_TURNS = 3;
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

/** What one answer of the model's service means for the step, from its status and headers alone. */
export function answerClass(status: number, headers: { [name: string]: string }, now: number, margin: number): { errorClass: ErrorClass; resumeAt?: number; stop?: true } | null {
  if (status < 400) return null;
  // Its text may be Anthropic's notice about extra usage: the run stops and the text is reported as it is.
  if (status === 400) return { errorClass: "refused", stop: true };
  if (status === 401 || status === 403) return { errorClass: "engine" };
  if (status === 429) {
    const state = headers["anthropic-ratelimit-unified-status"];
    if (state === "rejected") {
      const reset = Number(headers["anthropic-ratelimit-unified-reset"]);
      return { errorClass: "limit", resumeAt: Number.isFinite(reset) && reset > 0 ? reset * 1000 + margin : now + 3_600_000 };
    }
    return { errorClass: "passing" };
  }
  if (status === 529 || status >= 500) return { errorClass: "passing" };
  return { errorClass: "engine" };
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

class Step {
  transcript: string[] = [];
  turns = 0;
  costUsd = 0;
  inputTokens = 0;
  outputTokens = 0;
  readonly deadline: number;
  readonly request: Request;
  readonly route: ModelRoute;
  readonly mcp: Map<string, McpSession>;
  constructor(request: Request, route: ModelRoute, mcp: Map<string, McpSession>) {
    this.request = request;
    this.route = route;
    this.mcp = mcp;
    this.deadline = Date.now() + request.agent.limits!.minutes * 60_000;
  }
  get usage(): Usage {
    return { inputTokens: this.inputTokens, outputTokens: this.outputTokens, costUsd: this.costUsd, turns: this.turns };
  }
  get text(): string {
    let text = `${this.transcript.join("\n")}\n`;
    for (const [name, value] of Object.entries(this.route.env)) if (name !== "ANTHROPIC_BASE_URL") text = text.replaceAll(value, "[route token]");
    return text;
  }
  fail(reason: string, errorClass?: ErrorClass, resumeAt?: number, limit?: "turns"): Error {
    const found = errorClass ? { errorClass, ...(resumeAt !== undefined && { resumeAt }) } : classify(reason);
    return new StepError(reason, found.errorClass, { ...(found.resumeAt !== undefined && { resumeAt: found.resumeAt }), ...(limit && { limit }), usage: this.usage, transcript: this.text });
  }
}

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
  #settle: (() => void) | null = null;
  #exited = false;
  readonly #child;
  readonly #pidFile: string;
  readonly #calls: Promise<void>[] = [];
  readonly #exit: Promise<number>;

  readonly #step: Step;
  readonly #workspace: SandboxWorkspace;

  constructor(step: Step, workspace: SandboxWorkspace, args: string[], env: { [name: string]: string }, dir: string) {
    this.#step = step;
    this.#workspace = workspace;
    const seconds = Math.max(1, Math.ceil((step.deadline - Date.now()) / 1000));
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
    step.request.signal.addEventListener("abort", () => this.stop(), { once: true });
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
    this.#step.transcript.push(JSON.stringify({ type: "conveyor.response", ...answer }));
    // A 400 ends the step now: nothing is sent again, whatever Pi would do next.
    if (answer.status === 400) this.stop();
  }

  #line(line: string): void {
    let message: Message;
    try {
      message = JSON.parse(line);
    } catch {
      return void this.#step.transcript.push(line);
    }
    if (message.type === "extension_ui_request" && message.method === "input" && message.title === "conveyor-mcp") {
      return void this.#calls.push(this.#relay(message));
    }
    // A picture is kept as an artifact by name; its bytes are not repeated in the transcript.
    if (message.type !== "message_update" && message.type !== "tool_execution_update") this.#step.transcript.push(line.replace(/"data":"[A-Za-z0-9+/=]{200,}"/g, '"data":"[picture]"'));
    if (message.type === "message_end" && message.message?.role === "assistant") {
      const { usage, errorMessage, stopReason } = message.message;
      if (usage) {
        this.#step.inputTokens += (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
        this.#step.outputTokens += usage.output ?? 0;
        this.#step.costUsd += usage.cost?.total ?? 0;
      }
      // A request that Conveyor's own abort cut off is not an error, and not a turn.
      if (stopReason === "aborted") return;
      if (stopReason === "error" || errorMessage) this.errors.push(String(errorMessage ?? "the model's service answered with an error"));
      else this.#step.turns++;
    } else if (message.type === "tool_execution_end" && message.toolName === "StructuredOutput" && !message.isError) {
      this.result = message.result?.details;
    } else if (message.type === "turn_end") {
      if (this.result === undefined && !this.aborted && this.#step.turns >= this.cap) this.abort();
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
      const result = (await session.call(tool, args ?? {}, this.#step.request.signal)) as Message;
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

export class PiAgent implements AgentBackend {
  #options: PiOptions;

  constructor(options: PiOptions = {}) {
    this.#options = options;
  }

  async run(request: Request): Promise<{ output: Json; usage: Usage; transcript: string }> {
    const { agent, input, schema, signal, traceparent, servers, lock, gates, services } = request;
    const packages = request.packages ?? [];
    const workspace = request.workspace as Partial<SandboxWorkspace>;
    if (!workspace.openModelRoute || !workspace.hostRepo) throw new Error("agent steps run in a container: use the docker executor");
    if (!agent.limits) throw new Error(`agent "${agent.name}" has no limits`);
    const provider = this.#options.provider ?? PI_EXTENSION_PROVIDER;
    const unknownTool = agent.tools.find((tool) => !PI_TOOLS[tool]);
    if (unknownTool) throw new StepError(`Pi has no tool for "${unknownTool}", which agent "${agent.name}" names`, "refused");
    const prompt = [renderPrompt(agent.prompt.text ?? "", input), ...(request.continues ? [goingOn(request.continues)] : [])].join("\n\n");
    const told = await instructions(workspace.hostRepo);
    const canRun = agent.tools.includes("Bash");
    const size = sizeLimit(input.changeLimits as unknown as ChangeLimits | undefined, { canRun, size: input.changeSize as unknown as (ChangeSize & { against: string }) | undefined });
    const limit = agent.atTurnLimit ? turnLimit(agent.limits.turns) : "";
    const system = [told.text, allowance((input.allowedProtected ?? []) as string[]), size, limit, canRun ? checks(gates, services) : readOnlyChecks(gates, services, packages)].filter(Boolean).join("\n\n");

    const mcp = new Map<string, McpSession>();
    const dir = `/tmp/conveyor-pi-${randomBytes(8).toString("hex")}`;
    let route: ModelRoute | undefined;
    let proc: Process | undefined;
    try {
      for (const server of servers) {
        if (!this.#options.mcp) throw new Error(`agent "${agent.name}" names MCP servers and this backend has no MCP client`);
        mcp.set(server.name, await this.#options.mcp.open({ server, lock, signal, traceparent }));
      }
      route = await (workspace as SandboxWorkspace).openModelRoute();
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
      await this.#write(workspace as SandboxWorkspace, `${dir}/config.json`, JSON.stringify({ schema, tools }));
      await this.#write(workspace as SandboxWorkspace, `${dir}/conveyor-extension.mjs`, await readFileText());
      // Pi's own retry is off: the engine's retries are journaled and fixed.
      await this.#write(workspace as SandboxWorkspace, `${dir}/pi/settings.json`, JSON.stringify({ retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } } }));
      if (system) await this.#write(workspace as SandboxWorkspace, `${dir}/instructions.md`, system);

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
      const step = new Step(request, route, mcp);
      step.transcript.push(JSON.stringify({
        type: "conveyor.step", backend: "pi", agentVersion: PI_VERSION, provider, model: agent.model, thinking: this.#options.thinking ?? "medium", tools: names, mcp: agent.mcp,
        limits: agent.limits, traceparent, instructions: told.files, system, prompt, schema,
        ...(request.pictures && { pictures: request.pictures.map(({ label, artifact }) => ({ label, artifact })) }),
      }));
      proc = new Process(step, workspace as SandboxWorkspace, args, env, dir);
      const output = await this.#result(step, proc, prompt, request, schema);
      return { output, usage: step.usage, transcript: step.text };
    } finally {
      await proc?.close().catch(() => {});
      if (route) {
        await route.close();
        // Whatever the extension left in its home, temp and config folders goes with the step's own folder.
        await request.workspace.run(`rm -rf ${dir}`, AbortSignal.timeout(30_000)).catch(() => {});
      }
      await Promise.all([...mcp.values()].map((server) => server.close().catch(() => {})));
    }
  }

  async #result(step: Step, proc: Process, prompt: string, request: Request, schema: Schema): Promise<Json> {
    const { agent, signal } = request;
    const limits = agent.limits!;
    const margin = this.#options.resumeMarginMs ?? 60_000;
    const { prompt: labels, images } = pictures(request);
    let message = labels ? `${prompt}\n\n${labels}` : prompt;
    let attach: Message[] = images;
    let repair = false;
    let lastAsk = false;
    const outOfTurns = () => step.fail(`the agent reached its limit of ${limits.turns} turns`, "limit", undefined, "turns");
    const timer = setTimeout(() => proc.abort(), Math.max(0, step.deadline - Date.now()));
    try {
      for (;;) {
        proc.cap = lastAsk ? limits.turns + LAST_ASK_TURNS : limits.turns;
        proc.aborted = false;
        proc.result = undefined;
        proc.errors = [];
        const before = proc.answers.length;
        proc.send({ type: "prompt", message, ...(attach.length && { images: attach }) });
        attach = [];
        await proc.settled();
        if (signal.aborted) throw step.fail((signal.reason as Error).message);
        for (const answer of proc.answers.slice(before)) {
          const found = answerClass(answer.status, answer.headers, Date.now(), margin);
          if (!found) continue;
          const reason = `the model's service answered ${answer.status}${proc.errors[0] ? `: ${proc.errors[0]}` : ""}`;
          if (found.stop) throw step.fail(`${reason}. The run is stopped: this may be Anthropic's notice about extra usage, and the prompt is not changed to avoid it`, found.errorClass);
          throw step.fail(reason, found.errorClass, found.resumeAt);
        }
        if (Date.now() >= step.deadline - 1000) throw step.fail(`the agent reached its limit of ${limits.minutes} minutes`, "limit");
        if (proc.exited && proc.result === undefined) {
          const reason = proc.errors[0] ?? `Pi ended without a result: ${proc.stderr.trim()}`;
          throw step.fail(reason);
        }
        // Pi refuses a result that does not match the schema and stops when the same refusal repeats: that is an invalid result.
        if (proc.errors.length && proc.result === undefined) throw step.fail(proc.errors[0]!, /StructuredOutput failed \d+ times/.test(proc.errors[0]!) ? "invalid" : undefined);

        let problem: string;
        if (proc.result !== undefined) {
          const found = mismatch(schema, proc.result);
          if (!found) return proc.result;
          problem = found;
        } else if (proc.aborted) {
          if (!agent.atTurnLimit || lastAsk) throw outOfTurns();
          lastAsk = true;
          message = agent.atTurnLimit;
          continue;
        } else {
          problem = "no result was returned through StructuredOutput";
        }
        if (lastAsk) throw outOfTurns();
        if (repair) throw step.fail(`the result is still invalid after one repair: ${problem}`, "invalid");
        if (Date.now() >= step.deadline - 1000 || step.turns >= limits.turns) throw step.fail(`the result is invalid and the agent reached its limits before a repair: ${problem}`, "invalid");
        repair = true;
        message = `Your result was not valid: ${problem}\nReturn a result that matches the required schema, by calling StructuredOutput.`;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async #write(workspace: SandboxWorkspace, path: string, text: string): Promise<void> {
    const child = workspace.spawn(["sh", "-c", 'cat > "$1"', "sh", path]);
    child.stdin.on("error", () => {});
    child.stdin.end(text);
    const code = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
    if (code !== 0) throw new Error(`could not write ${path} in the run's container`);
  }
}

const readFileText = () => readFile(EXTENSION_FILE, "utf8");
