// The session rules every agent backend shares: what the agent is told, its MCP servers, the turn and minute limits,
// the one last ask at the turn limit, the single repair, and the error classes. A backend only sends a message in its
// own protocol and reports what came back, as a Reply.
import {
  classify, mismatch, StepError, UNREACHABLE, type AgentBackend, type ChangeLimits, type ChangeSize, type ErrorClass, type InFlight, type Json, type Limits, type McpCaller,
  type McpSession, type Schema, type Usage,
} from "@conveyor/kernel";
import type { SandboxWorkspace } from "@conveyor/sandbox";
import { allowance, checks, goingOn, instructions, readOnlyChecks, renderPrompt, sizeLimit, turnLimit, waitingFor } from "./prompt.ts";

export type Request = Parameters<AgentBackend["run"]>[0];

/** The turns of the one ask at an agent's turn limit: the result, and room for a response that does not call for it. */
export const LAST_ASK_TURNS = 3;

/** What the agent is told, checked before anything that costs: a prompt that cannot be filled ends the step. */
export async function prepare(request: Request): Promise<{ workspace: SandboxWorkspace; limits: Limits; prompt: string; system: string; files: string[] }> {
  const { agent, input, gates, services } = request;
  const workspace = request.workspace as Partial<SandboxWorkspace>;
  if (!workspace.openModelRoute || !workspace.hostRepo) throw new Error("agent steps run in a container: use the docker executor");
  if (!agent.limits) throw new Error(`agent "${agent.name}" has no limits`);
  const prompt = [renderPrompt(agent.prompt.text ?? "", input), ...(request.continues ? [goingOn(request.continues)] : [])].join("\n\n");
  const told = await instructions(workspace.hostRepo);
  const canRun = agent.tools.includes("Bash");
  const size = sizeLimit(input.changeLimits as unknown as ChangeLimits | undefined, { canRun, size: input.changeSize as unknown as (ChangeSize & { against: string }) | undefined });
  const waiting = waitingFor(input.inFlight as unknown as InFlight[] | undefined);
  const limit = agent.atTurnLimit ? turnLimit(agent.limits.turns) : "";
  const system = [told.text, allowance((input.allowedProtected ?? []) as string[]), size, waiting, limit, canRun ? checks(gates, services) : readOnlyChecks(gates, services, request.packages ?? [])]
    .filter(Boolean).join("\n\n");
  return { workspace: workspace as SandboxWorkspace, limits: agent.limits, prompt, system, files: told.files };
}

/** The agent's MCP servers, held on this computer for the step. Fills `into` as they open, so that a failure still closes those. */
export async function openMcp(request: Request, caller: McpCaller | undefined, into: Map<string, McpSession>): Promise<void> {
  const { agent, servers, lock, signal, traceparent } = request;
  for (const server of servers) {
    if (!caller) throw new Error(`agent "${agent.name}" names MCP servers and this backend has no MCP client`);
    into.set(server.name, await caller.open({ server, lock, signal, traceparent }));
  }
}

export async function closeMcp(mcp: Map<string, McpSession>): Promise<void> {
  await Promise.all([...mcp.values()].map((server) => server.close().catch(() => {})));
}

export async function writeFile(workspace: SandboxWorkspace, path: string, text: string): Promise<void> {
  const child = workspace.spawn(["sh", "-c", 'cat > "$1"', "sh", path]);
  child.stdin.on("error", () => {});
  child.stdin.end(text);
  const code = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
  if (code !== 0) throw new Error(`could not write ${path} in the run's container`);
}

/** One step's transcript and usage, across the first ask, the last ask and the repair. */
export class SessionRecord {
  transcript: string[] = [];
  turns = 0;
  costUsd = 0;
  inputTokens = 0;
  outputTokens = 0;
  readonly #routeEnv: { [name: string]: string };

  constructor(routeEnv: { [name: string]: string }) {
    this.#routeEnv = routeEnv;
  }

  get usage(): Usage {
    return { inputTokens: this.inputTokens, outputTokens: this.outputTokens, costUsd: this.costUsd, turns: this.turns };
  }

  /** The one-time token is dead by now; it is still kept out of what is stored. */
  get text(): string {
    let text = `${this.transcript.join("\n")}\n`;
    for (const [name, value] of Object.entries(this.#routeEnv)) if (name !== "ANTHROPIC_BASE_URL") text = text.replaceAll(value, "[route token]");
    return text;
  }

  /** An error that says which kind it is, so that the engine retries, parks or ends the run by it. */
  fail(reason: string, errorClass?: ErrorClass, resumeAt?: number, limit?: "turns"): StepError {
    const found = errorClass ? { errorClass, ...(resumeAt !== undefined && { resumeAt }) } : classify(reason);
    return new StepError(reason, found.errorClass, {
      ...(found.resumeAt !== undefined && { resumeAt: found.resumeAt }), ...(limit && { limit }), usage: this.usage, transcript: this.text,
    });
  }
}

/** A failed answer of the model's service, as a backend saw it. */
export interface Failure {
  reason: string;
  status?: number;
  headers?: { [name: string]: string };
  /** Set when the backend was told the subscription's usage limit was reached. */
  usageLimit?: boolean;
  /** When that limit lifts, in seconds. */
  resetsAt?: number;
}

/** What came back from one message. */
export type Reply =
  | { kind: "output"; value: Json }
  | { kind: "invalid"; problem: string }
  | { kind: "turns" }
  | { kind: "timeout" }
  | { kind: "refused"; reason: string }
  | ({ kind: "failed" } & Failure)
  | { kind: "ended"; reason: string };

export interface Ask {
  first: boolean;
  lastAsk: boolean;
  /** The turns this message may use. */
  turnsLeft: number;
  /** When the step's minutes end, in milliseconds since the epoch. */
  deadline: number;
}

export interface Backend {
  record: SessionRecord;
  ask(message: string, ask: Ask): Promise<Reply>;
  /** True when the backend already asked once by itself for a missing result, which is then the step's one repair. */
  reminded?: () => boolean;
}

/** The one reading of a failed answer, for every backend. */
export function failureClass(failure: Failure, now: number, margin: number): { reason: string; errorClass: ErrorClass; resumeAt?: number } {
  const { reason, status, headers = {} } = failure;
  if (reason.includes(UNREACHABLE)) return { reason, errorClass: "unreachable" };
  if (failure.usageLimit || (status === 429 && headers["anthropic-ratelimit-unified-status"] === "rejected")) {
    const at = Number(failure.resetsAt ?? headers["anthropic-ratelimit-unified-reset"]);
    const resumeAt = Number.isFinite(at) && at > 0 ? at * 1000 + margin : classify(reason, now).resumeAt ?? now + 3_600_000;
    return { reason, errorClass: "limit", resumeAt };
  }
  // Its text may be Anthropic's notice about extra usage: the run stops and the text is reported as it is.
  if (status === 400) {
    return { reason: `${reason}. The run is stopped: this may be Anthropic's notice about extra usage, and the prompt is not changed to avoid it`, errorClass: "refused" };
  }
  if (status === 401 || status === 403) return { reason, errorClass: "engine" };
  if (status !== undefined && (status === 429 || status === 529 || status >= 500)) return { reason, errorClass: "passing" };
  return { reason, ...classify(reason, now) };
}

/** Why an answer from another model than the one asked for is refused. */
export function modelProblem(backend: string, asked: string, answered: string): string {
  return `${backend} would use model "${answered}", not "${asked}"`;
}

export interface SessionOptions {
  prompt: string;
  limits: Limits;
  atTurnLimit?: string;
  schema: Schema;
  signal: AbortSignal;
  /** Waited past a usage limit's reset time, so that the first request after it is not the one that sees it lift. */
  margin: number;
  deadline: number;
}

/**
 * The first ask, and the one repair in the same session when its result is invalid. An agent with `atTurnLimit` that
 * runs out of turns is asked that once, in the same session; with no valid result then, the step fails at its limit.
 */
export async function runSession(backend: Backend, { prompt, limits, atTurnLimit, schema, signal, margin, deadline }: SessionOptions): Promise<Json> {
  const { record } = backend;
  let message = prompt;
  let first = true;
  let repaired = false;
  let lastAsk = false;
  const outOfTurns = () => record.fail(`the agent reached its limit of ${limits.turns} turns`, "limit", undefined, "turns");
  for (;;) {
    const reply = await backend.ask(message, { first, lastAsk, turnsLeft: lastAsk ? LAST_ASK_TURNS : limits.turns - record.turns, deadline });
    first = false;
    // Stopped by the step's timeout or a cancel: what was used is still recorded.
    if (signal.aborted) throw record.fail((signal.reason as Error).message);
    let problem: string;
    if (reply.kind === "refused") throw record.fail(reply.reason, "refused");
    if (reply.kind === "timeout") throw record.fail(`the agent reached its limit of ${limits.minutes} minutes`, "limit");
    if (reply.kind === "ended") throw record.fail(reply.reason);
    if (reply.kind === "failed") {
      const found = failureClass(reply, Date.now(), margin);
      throw record.fail(found.reason, found.errorClass, found.resumeAt);
    }
    if (reply.kind === "turns") {
      if (!atTurnLimit || lastAsk) throw outOfTurns();
      lastAsk = true;
      message = atTurnLimit;
      continue;
    }
    if (reply.kind === "invalid") problem = reply.problem;
    else {
      const found = mismatch(schema, reply.value);
      if (!found) return reply.value;
      problem = found;
    }
    if (lastAsk) throw outOfTurns();
    if (repaired || backend.reminded?.()) throw record.fail(`the result is still invalid after one repair: ${problem}`, "invalid");
    const spent = record.turns >= limits.turns ? `its limit of ${limits.turns} turns` : Date.now() >= deadline - 1000 ? `its limit of ${limits.minutes} minutes` : null;
    if (spent) throw record.fail(`the result is invalid and the agent reached ${spent} before a repair: ${problem}`, "invalid");
    repaired = true;
    message = `Your result was not valid: ${problem}\nReturn a result that matches the required schema, by calling StructuredOutput.`;
  }
}
