// One question to the Ask agent: unmodified, pinned Claude Code, run headless in
// a box with no repository and no built-in tool. The eight read tools reach it
// over its own pipes; this process answers them.
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { FIXED_ENV } from "@conveyor/agent";
import { askTools, type AskTool, type Source } from "@conveyor/ask";
import { classify } from "@conveyor/kernel";
import type { Box } from "@conveyor/sandbox";

/** The agent's whole tool list, all of them read-only. Another tool is a change a person approves first. */
export const TOOLS = ["now", "find_runs", "run_story", "step_detail", "search_log", "measures", "guide", "settings"] as const;
const SERVER = "conveyor";
const NAMES: string[] = TOOLS.map((name) => `mcp__${SERVER}__${name}`);
const CLAUDE = "/usr/local/bin/claude";
/** How long Claude Code is given to report after being interrupted, before it is killed. */
const STOP_SECONDS = 10;

export interface Settings {
  model: string;
  turns: number;
  usd: number;
  minutes: number;
  idleMinutes: number;
  /** What questions may cost in 24 hours at list price, counted apart from the runs' daily cap. Null is no limit. */
  dailyUsd: number | null;
}

export type Event = { type: "tool"; name: string } | { type: "text"; text: string };

/** What a conversation keeps between its questions. It lives as long as its box. */
export interface Conversation {
  box: Box;
  /** Claude Code's session, which the next question goes on with. */
  session: string | null;
  /** What Claude Code has reported for the whole session so far. */
  reportedUsd: number;
}

export interface Answered {
  tools: string[];
  costUsd: number;
  estimated: boolean;
  stopped: boolean;
  /** Why there is no whole answer, in words for the person who asked. */
  error?: string;
  /** When a usage limit lifts. */
  resumesAt?: number;
  /** The agent did not run as defined: its box is not used again. */
  refused?: true;
}

export function fixedTools(source: Source): AskTool[] {
  const all = askTools(source);
  return TOOLS.map((name) => {
    const tool = all.find((t) => t.name === name);
    if (!tool) throw new Error(`Conveyor has no read tool "${name}"`);
    return tool;
  });
}

/** Why the agent may not go on with what Claude Code says it has, or null. */
export function refusal(init: { model?: string; tools?: string[]; mcp_servers?: { name: string; status: string }[] }, model: string): string | null {
  const tools = init.tools ?? [];
  const extra = tools.filter((t) => !NAMES.includes(t));
  if (extra.length) return `the agent may have only Conveyor's eight read tools, and Claude Code also reports ${extra.join(", ")}`;
  const missing = NAMES.filter((t) => !tools.includes(t));
  if (missing.length) return `Claude Code has no tool ${missing.join(", ")}`;
  const servers = init.mcp_servers ?? [];
  if (servers.length !== 1 || servers[0]!.name !== SERVER || servers[0]!.status !== "connected") return "Claude Code did not connect Conveyor's tools alone";
  if (init.model !== model) return `Claude Code would use model "${init.model}", not "${model}"`;
  return null;
}

const when = (at: number) => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });

type Message = { [key: string]: any };

export async function ask(
  conversation: Conversation, question: string,
  options: { settings: Settings; tools: AskTool[]; budgetUsd: number; signal: AbortSignal; emit: (event: Event) => void },
): Promise<Answered> {
  const { settings, tools, budgetUsd, signal, emit } = options;
  const { box } = conversation;
  const system = await readFile(new URL("./prompt.md", import.meta.url), "utf8");
  const used: string[] = [];
  const route = await box.openModelRoute();
  try {
    if (signal.aborted) return { tools: used, costUsd: 0, estimated: false, stopped: true };
    const seconds = Math.round(settings.minutes * 60);
    const pidFile = `/tmp/ask-${Math.random().toString(36).slice(2)}.pid`;
    const args = [
      CLAUDE, "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--model", settings.model, "--system-prompt", system,
      // No built-in tool, setting, hook, instruction file or MCP server but the one held here.
      "--tools", "", "--setting-sources=", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { [SERVER]: { type: "sdk", name: SERVER } } }),
      "--disable-slash-commands", "--allowedTools", NAMES.join(","), "--permission-mode", "default", "--permission-prompts", "none",
      "--max-turns", String(settings.turns), "--max-budget-usd", budgetUsd.toFixed(6),
      ...(conversation.session ? ["--resume", conversation.session] : []),
    ];
    const child = box.spawn(
      ["sh", "-c", 'echo $$ > "$1"; shift; exec "$@"', "sh", pidFile, "timeout", "--signal=INT", `--kill-after=${STOP_SECONDS}`, String(seconds), ...args],
      { ...FIXED_ENV, ENABLE_TOOL_SEARCH: "false", CLAUDE_CONFIG_DIR: "/tmp/claude", ...route.env },
    );
    const started = Date.now();
    let result: Message | null = null;
    let refused: string | null = null;
    let stderr = "";
    let resetsAt: number | null = null;
    let responded = false;
    let wrote = false;
    let gap = false;
    let kill: NodeJS.Timeout | undefined;
    const interrupt = () => {
      if (kill) return;
      // The question may be stopped before the process has named itself.
      box.spawn(["sh", "-c", 'n=0; while [ ! -s "$1" ] && [ $n -lt 50 ]; do sleep 0.1; n=$((n+1)); done; kill -INT "$(cat "$1")"', "sh", pidFile]).on("error", () => {});
      kill = setTimeout(() => child.kill("SIGKILL"), STOP_SECONDS * 1000);
    };
    signal.addEventListener("abort", interrupt, { once: true });
    // For a docker client that never returns: Claude Code's own clock is `timeout` above.
    const overdue = setTimeout(() => child.kill("SIGKILL"), (seconds + 2 * STOP_SECONDS) * 1000);

    const send = (message: Message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const answering: Promise<void>[] = [];
    /** Claude Code asks for an MCP message to be delivered to the server this process holds. */
    const deliver = async ({ request_id, request }: Message) => {
      const reply = (response: Message) => send({ type: "control_response", response });
      if (request?.subtype !== "mcp_message" || request.server_name !== SERVER) return void reply({ subtype: "error", request_id, error: "not supported" });
      const rpc = request.message;
      let body: Message = { result: {} };
      if (rpc.method === "initialize") body = { result: { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: SERVER, version: "1" } } };
      else if (rpc.method === "tools/list") body = { result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema, annotations: { readOnlyHint: true } })) } };
      else if (rpc.method === "tools/call") {
        const tool = tools.find((t) => t.name === rpc.params.name);
        if (!tool || refused) body = { error: { code: -32602, message: `there is no tool "${rpc.params.name}"` } };
        else {
          used.push(tool.name);
          emit({ type: "tool", name: tool.name });
          try {
            body = { result: { content: [{ type: "text", text: await tool.answer(rpc.params.arguments ?? {}) }] } };
          } catch (error) {
            body = { result: { content: [{ type: "text", text: (error as Error).message }], isError: true } };
          }
        }
      }
      reply({ subtype: "success", request_id, response: { mcp_response: { jsonrpc: "2.0", id: rpc.id ?? 0, ...body } } });
    };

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
        return;
      }
      if (message.type === "control_request") return void answering.push(deliver(message));
      const info = message.rate_limit_info ?? message.api_error_params?.rate_limit_info;
      if (info?.status === "rejected" && Number.isFinite(Number(info.resetsAt))) resetsAt = Number(info.resetsAt);
      if (message.type === "system" && message.subtype === "init") {
        refused = refusal(message, settings.model);
        if (refused) return interrupt();
        conversation.session = message.session_id;
      } else if (message.type === "stream_event" && !refused) {
        const { event } = message;
        if (event.type === "message_start") {
          responded = true;
          gap = wrote;
        }
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          emit({ type: "text", text: gap ? `\n\n${event.delta.text}` : event.delta.text });
          wrote = true;
          gap = false;
        }
      } else if (message.type === "result") {
        result = message;
        child.stdin.end();
      }
    });

    send({ type: "control_request", request_id: "conveyor-init", request: { subtype: "initialize" } });
    send({ type: "user", message: { role: "user", content: question }, parent_tool_use_id: null, session_id: conversation.session ?? "" });

    let code: number;
    try {
      code = await exit;
      await read;
      await Promise.all(answering);
    } finally {
      signal.removeEventListener("abort", interrupt);
      clearTimeout(kill);
      clearTimeout(overdue);
      child.kill("SIGKILL");
    }

    // `result` is set inside a callback, which the type checker does not follow.
    const report = result as Message | null;
    // A report's cost covers the whole session, the questions before this one included.
    const reported = typeof report?.total_cost_usd === "number" ? report.total_cost_usd : null;
    const costUsd = reported !== null ? Math.max(0, reported - conversation.reportedUsd) : responded ? budgetUsd : 0;
    if (reported !== null) conversation.reportedUsd = reported;
    const spent = { tools: used, costUsd, estimated: reported === null && responded };
    const failed = (error: string, more: Partial<Answered> = {}): Answered => ({ ...spent, stopped: false, error, ...more });

    if (refused) return failed(`Conveyor refused to start the agent: ${refused}.`, { refused: true });
    if (signal.aborted) return { ...spent, stopped: true };
    // 124 is `timeout` saying it interrupted; a kill after that reads 137.
    if (code === 124 || (code === 137 && Date.now() - started >= seconds * 1000)) return failed(`The question reached its limit of ${settings.minutes} minutes. Ask a narrower one.`);
    if (!report) return failed(`Claude Code ended without an answer: ${stderr.trim() || `exit ${code}`}`);
    if (report.subtype === "error_max_turns") return failed(`The question reached its limit of ${settings.turns} turns. Ask a narrower one.`);
    if (report.subtype === "error_max_budget_usd") return failed(`The question reached its spending limit of $${budgetUsd.toFixed(2)}. Ask a narrower one.`);
    if (report.subtype !== "success" || report.is_error) {
      const reason = String(report.result ?? report.errors?.join("; ") ?? report.subtype);
      if (report.api_error === "usage_limit_reached") {
        const at = Number(resetsAt ?? report.api_error_params?.rate_limit_info?.resetsAt);
        const resumesAt = Number.isFinite(at) && at > 0 ? at * 1000 : classify(`Claude Code failed: ${reason}`).resumeAt;
        return failed(`Claude's usage limit is reached${resumesAt ? `. It lifts ${when(resumesAt)}` : ""}.`, resumesAt ? { resumesAt } : {});
      }
      return failed(`Claude Code failed: ${reason}`);
    }
    return { ...spent, stopped: false };
  } finally {
    await route.close().catch(() => {});
  }
}
