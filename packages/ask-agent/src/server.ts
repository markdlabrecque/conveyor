// The Ask agent's addresses, behind `convey serve`:
//   GET  /api/ask       the last 24 hours' spending, its limit, and whether a question is running
//   POST /api/ask       {question, session?, run?}; streams one JSON object a line
//   POST /api/ask/stop  {session}; ends the question under way
//   POST /api/ask/end   {session}; ends the conversation and removes its container
// Conversations are held in memory and in their box, and nowhere else.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { pageOrigin } from "@conveyor/kernel";
import type { AskTool, Source } from "@conveyor/ask";
import type { Box } from "@conveyor/sandbox";
import { ask, fixedTools, type Answered, type Conversation, type Settings } from "./agent.ts";
import { record, spentLast24h } from "./costs.ts";

/** Conversations held at once, one for each open page. The longest idle one makes room. */
const MAX_CONVERSATIONS = 4;
const MAX_BODY = 16_000;
const MAX_QUESTION = 4000;

export const settings = (): Settings => JSON.parse(readFileSync(new URL("../settings.json", import.meta.url), "utf8")) as Settings;

export interface AskOptions {
  source: Source;
  sandbox: { box(id: string): Promise<Box>; sweep(): Promise<void> };
  settings?: Settings;
  /** One more name the page is opened with, over https, besides the loopback ones. */
  allowHost?: string | null;
  warn?: (message: string) => void;
}

interface Held {
  id: string;
  conversation: Promise<Conversation>;
  /** Set while a question is under way. */
  stop: AbortController | null;
  idle: NodeJS.Timeout | null;
  lastAt: number;
}

export interface AskService {
  /** Whether this handler answers the request's address. */
  owns(url: string): boolean;
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
  /** Removes what a killed process left in Docker. */
  start(): Promise<void>;
  /** Ends every conversation and removes its container. */
  close(): Promise<void>;
}

export function askService(options: AskOptions): AskService {
  const config = options.settings ?? settings();
  const warn = options.warn ?? (() => {});
  const { dataDir } = options.source;
  /** The chat's limits and spending: the page and the agent are given the same reading. */
  const chat = async () => ({ ...config, limitUsd: config.dailyUsd, spentUsd: await spentLast24h(dataDir) });
  const held = new Map<string, Held>();
  /** The one question under way, which `close` waits for. */
  let running: Promise<void> | null = null;
  let busy = false;
  let tools: AskTool[] | undefined;

  async function end(id: string): Promise<void> {
    const found = held.get(id);
    if (!found) return;
    held.delete(id);
    if (found.idle) clearTimeout(found.idle);
    found.stop?.abort();
    const conversation = await found.conversation.catch(() => null);
    await conversation?.box.dispose().catch((error: Error) => warn(`the Ask agent's container was not removed: ${error.message}`));
  }

  function open(): Held {
    if (held.size >= MAX_CONVERSATIONS) {
      const oldest = [...held.values()].filter((h) => !h.stop).sort((a, b) => a.lastAt - b.lastAt)[0];
      if (oldest) void end(oldest.id);
    }
    const id = randomBytes(12).toString("hex");
    const conversation = options.sandbox.box(`ask-${id}`).then((box) => ({ box, session: null, reportedUsd: 0 }));
    conversation.catch(() => {});
    const made: Held = { id, conversation, stop: null, idle: null, lastAt: Date.now() };
    held.set(id, made);
    return made;
  }

  const read = (request: IncomingMessage) => new Promise<string | null>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      if ((size += chunk.length) <= MAX_BODY) chunks.push(chunk);
    });
    request.on("end", () => resolve(size > MAX_BODY ? null : Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

  const json = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    response.end(JSON.stringify(body));
  };

  /** Runs one question and streams it. The caller has already marked the service busy. */
  async function question(found: Held, text: string, response: ServerResponse, budgetUsd: number): Promise<void> {
    const started = Date.now();
    const stop = (found.stop = new AbortController());
    if (found.idle) clearTimeout(found.idle);
    response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    const emit = (event: object) => void (response.writableEnded || response.destroyed || response.write(`${JSON.stringify(event)}\n`));
    // A page that goes away mid-answer stops its question.
    response.on("close", () => { if (!response.writableEnded) stop.abort(); });
    emit({ type: "session", session: found.id });
    let answered: Answered | null = null;
    let broken = false;
    try {
      const conversation = await found.conversation;
      tools ??= fixedTools({ ...options.source, chat });
      answered = await ask(conversation, text, { settings: config, tools, budgetUsd, signal: stop.signal, emit });
    } catch (error) {
      broken = true;
      warn(`a question to the Ask agent failed: ${(error as Error).message}`);
      emit({ type: "error", message: stop.signal.aborted ? "The question was stopped." : `The question could not be answered: ${(error as Error).message}` });
    }
    const ms = Date.now() - started;
    if (answered) {
      await record(dataDir, {
        at: new Date(started).toISOString(), ms, tools: answered.tools, costUsd: answered.costUsd, ...(answered.estimated && { estimated: true }),
      }).catch((error: Error) => warn(`the question's cost was not recorded: ${error.message}`));
      const totals = { costUsd: answered.costUsd, ms, spentUsd: await spentLast24h(dataDir), limitUsd: config.dailyUsd };
      if (answered.error) emit({ type: "error", message: answered.error, ...(answered.resumesAt && { resumesAt: answered.resumesAt }), ...totals });
      else emit({ type: "done", stopped: answered.stopped, ...totals });
    }
    found.stop = null;
    found.lastAt = Date.now();
    // A box that failed or did not run as defined is not asked again.
    if (broken || answered?.refused) await end(found.id);
    else if (held.has(found.id)) {
      found.idle = setTimeout(() => void end(found.id), config.idleMinutes * 60_000);
      found.idle.unref();
    }
    response.end();
  }

  return {
    owns: (url) => /^\/api\/ask(\/(stop|end))?(\?|$)/.test(url),

    async handle(request, response) {
      try {
        const origin = pageOrigin(request.headers.host, options.allowHost);
        // Another site's name that resolves to 127.0.0.1 is refused.
        if (!origin) return json(response, 403, { error: "unknown host" });
        const path = (request.url ?? "").split("?")[0]!;
        if (request.method === "GET" && path === "/api/ask") {
          const { spentUsd, limitUsd } = await chat();
          return json(response, 200, { spentUsd, limitUsd, busy });
        }
        if (request.method !== "POST") return json(response, 405, { error: "POST only" });
        if (request.headers.origin !== origin) return json(response, 403, { error: "only Conveyor's own page may ask" });
        if ((request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return json(response, 415, { error: "the body must be JSON" });
        const text = await read(request);
        if (text === null) return json(response, 413, { error: "the body is too large" });
        let body: { question?: unknown; session?: unknown; run?: unknown };
        try {
          body = JSON.parse(text);
          if (!body || typeof body !== "object") throw new Error();
        } catch {
          return json(response, 400, { error: "the body must be a JSON object" });
        }
        const session = typeof body.session === "string" ? body.session : undefined;

        if (path !== "/api/ask") {
          const found = session ? held.get(session) : undefined;
          if (path === "/api/ask/stop") {
            found?.stop?.abort();
            return json(response, 200, { stopped: !!found?.stop });
          }
          if (session) await end(session);
          return json(response, 200, { ended: !!found });
        }

        const asked = typeof body.question === "string" ? body.question.trim() : "";
        if (!asked || asked.length > MAX_QUESTION) return json(response, 400, { error: `ask a question of at most ${MAX_QUESTION} characters` });
        const run = typeof body.run === "string" && /^[\w-]{1,100}$/.test(body.run) ? body.run : null;
        if (busy) return json(response, 409, { error: "another question is being answered; try again when it ends" });
        // Taken before anything is awaited, so that two questions cannot both start.
        busy = true;
        try {
          let budgetUsd = config.usd;
          if (config.dailyUsd !== null) {
            const spent = await spentLast24h(dataDir);
            if (spent >= config.dailyUsd) return json(response, 429, { error: `The chat's limit of $${config.dailyUsd.toFixed(2)} in 24 hours is reached.`, spentUsd: spent, limitUsd: config.dailyUsd });
            budgetUsd = Math.min(budgetUsd, config.dailyUsd - spent);
          }
          if (session && !held.has(session)) return json(response, 404, { error: "that conversation has ended; ask again to start a new one" });
          const found = session ? held.get(session)! : open();
          const context = [`Time now: ${new Date().toString()}.`, ...(run ? [`The run open in the person's page: ${run}.`] : [])];
          running = question(found, `${context.join("\n")}\n\n${asked}`, response, budgetUsd);
          await running;
        } finally {
          busy = false;
          running = null;
        }
      } catch (error) {
        warn(`the Ask address failed: ${(error as Error).message}`);
        if (!response.headersSent) json(response, 500, { error: (error as Error).message });
        else response.end();
      }
    },

    async start() {
      await options.sandbox.sweep().catch((error: Error) => warn(`the Ask agent's leftovers were not swept: ${error.message}`));
    },

    async close() {
      const ending = [...held.keys()].map(end);
      await running?.catch(() => {});
      await Promise.all(ending);
    },
  };
}
