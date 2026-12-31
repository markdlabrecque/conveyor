// MCP servers as workflow steps: the lock file, the live check against it and
// the call an mcp step makes. No model takes part.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  canonical, factoryFolder, hashOf, loadDefinitions, mismatch, validate, ValidationError, VERSION,
  type Json, type McpCaller, type McpLock, type McpServer, type McpSession, type McpTool, type Schema,
} from "@conveyor/kernel";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

type Tool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
type Locked = McpLock["servers"][string];

/** How long listing a server's tools may take, outside a step's own timeout. */
const LIST_MS = 60_000;
/** A step's timeout stops a call through its signal; the SDK's own 60s must not. */
const NO_LIMIT = 2 ** 31 - 1;

/** Connects, hands over the live tool list, and always closes, which ends a started server. */
async function connected<T>(
  server: McpServer, cwd: string, signal: AbortSignal, use: (client: Client, tools: Tool[], version: string) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "conveyor", version: VERSION }, { versionNegotiation: { mode: "auto" } });
  let stderr = "";
  let transport;
  if (server.command) {
    const [command, ...args] = server.command as [string, ...string[]];
    transport = new StdioClientTransport({ command, args, cwd, stderr: "pipe" });
    transport.stderr?.on("data", (chunk) => { stderr = (stderr + chunk).slice(-1000); });
  } else {
    transport = new StreamableHTTPClientTransport(new URL(server.url!));
  }
  const close = () => void client.close().catch(() => {});
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const options = { signal, timeout: NO_LIMIT };
    await client.connect(transport, options);
    const { tools } = await client.listTools(undefined, options);
    return await use(client, tools, client.getServerVersion()?.version ?? "");
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error;
    throw new Error([(reason as Error).message, stderr.trim()].filter(Boolean).join("\n"));
  } finally {
    signal.removeEventListener("abort", close);
    await client.close();
  }
}

function lockTool(tool: Tool): Locked["tools"][string] {
  const outputSchema = tool.outputSchema as Schema | undefined;
  return {
    schemaHash: hashOf({ inputSchema: tool.inputSchema, outputSchema: outputSchema ?? null }),
    ...(outputSchema && { outputSchema }),
  };
}

const pinned = (server: McpServer, version: string): string | null =>
  version === server.version ? null : `reports version "${version}", not the pinned "${server.version}"`;

async function list(server: McpServer, cwd: string): Promise<{ version: string; locked: Locked }> {
  return connected(server, cwd, AbortSignal.timeout(LIST_MS), async (_, tools, version) => ({
    version,
    locked: { version, tools: Object.fromEntries(tools.map((tool) => [tool.name, lockTool(tool)])) },
  }));
}

function differences(server: McpServer, live: Locked, locked: Locked | undefined): string[] {
  const version = pinned(server, live.version);
  const found = version ? [version] : [];
  for (const name of server.tools) if (!live.tools[name]) found.push(`allows tool "${name}", which the server does not list`);
  if (!locked) return [...found, "is not in factory/mcp.lock.json"];
  if (locked.version !== live.version) found.push(`was locked at version "${locked.version}" and now reports "${live.version}"`);
  for (const name of [...new Set([...Object.keys(live.tools), ...Object.keys(locked.tools)])].sort()) {
    const now = live.tools[name];
    const then = locked.tools[name];
    if (!then) found.push(`tool "${name}" is new since the lock`);
    else if (!now) found.push(`tool "${name}" is gone since the lock`);
    // The stored schema types branches and checks results, so it must be the server's too.
    else if (canonical(now) !== canonical(then)) found.push(`tool "${name}" has a different schema from the lock`);
  }
  return found;
}

export class McpSteps implements McpCaller {
  #cwd: string;

  /** `cwd` is where a server's command runs: the factory repository. */
  constructor(options: { cwd: string }) {
    this.#cwd = options.cwd;
  }

  async check(servers: McpServer[], lock: McpLock | null): Promise<string[]> {
    const found = await Promise.all(servers.map(async (server) => {
      const at = `MCP server "${server.name}"`;
      // A server with neither is already an error of the definitions.
      if (!server.command?.length && !server.url) return [];
      try {
        const { locked } = await list(server, this.#cwd);
        return differences(server, locked, lock?.servers?.[server.name]).map((text) => `${at}: ${text}`);
      } catch (error) {
        return [`${at}: cannot list its tools: ${(error as Error).message}`];
      }
    }));
    return found.flat();
  }

  async open({ server, lock, signal, traceparent }: Parameters<McpCaller["open"]>[0]): Promise<McpSession> {
    return new Promise((resolve, reject) => {
      let release = () => {};
      const held = new Promise<void>((done) => (release = done));
      const closed: Promise<void> = connected(server, this.#cwd, signal, async (client, tools, version) => {
        const unpinned = pinned(server, version);
        if (unpinned) throw new Error(`MCP server "${server.name}" ${unpinned}`);
        const allowed: McpTool[] = server.tools.map((name) => {
          const live = tools.find((t) => t.name === name);
          if (!live || lockTool(live).schemaHash !== lock?.servers?.[server.name]?.tools?.[name]?.schemaHash) {
            throw new Error(`tool "${name}" of MCP server "${server.name}" no longer matches factory/mcp.lock.json`);
          }
          return { name, ...(live.description && { description: live.description }), inputSchema: live.inputSchema as Json,
            ...(live.outputSchema && { outputSchema: live.outputSchema as Json }) };
        });
        resolve({
          tools: allowed,
          call: async (tool, args, stop) => {
            if (!server.tools.includes(tool)) throw new Error(`tool "${tool}" is not in the allowed tools of "${server.name}"`);
            return (await client.callTool(
              { name: tool, arguments: args as { [k: string]: unknown }, _meta: { traceparent } },
              { signal: stop, timeout: NO_LIMIT },
            )) as unknown as Json;
          },
          close: () => {
            release();
            return closed;
          },
        });
        await held;
      }).catch(reject);
    });
  }

  async call({ server, lock, tool, args, signal, traceparent }: Parameters<McpCaller["call"]>[0]): Promise<{ output: Json }> {
    const at = `tool "${tool}" of MCP server "${server.name}"`;
    if (!server.tools.includes(tool)) throw new Error(`${at} is not in the server's allowed tools`);
    return connected(server, this.#cwd, signal, async (client, tools, version) => {
      // The server may have changed since the run was created.
      const unpinned = pinned(server, version);
      if (unpinned) throw new Error(`MCP server "${server.name}" ${unpinned}`);
      const live = tools.find((t) => t.name === tool);
      if (!live || lockTool(live).schemaHash !== lock?.servers?.[server.name]?.tools?.[tool]?.schemaHash) {
        throw new Error(`${at} no longer matches factory/mcp.lock.json`);
      }
      const result = await client.callTool(
        { name: tool, arguments: args as { [k: string]: unknown }, _meta: { traceparent } },
        { signal, timeout: NO_LIMIT },
      );
      const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      if (result.isError) throw new Error(`${at} reported an error: ${text}`);
      const structured = result.structuredContent as Json | undefined;
      if (live.outputSchema) {
        const problem = structured === undefined ? "it has no structured content" : mismatch(live.outputSchema as Schema, structured);
        if (problem) throw new Error(`${at}: the result does not match its output schema: ${problem}`);
      }
      return { output: structured ?? { text } };
    });
  }
}

/** Keys in a fixed order, so that a new lock differs only where a server does. */
const sorted = (value: unknown): unknown => JSON.parse(canonical(value));

/** Lists every server in the working factory/mcp.ts and writes factory/mcp.lock.json, or mcp.lock.json at a plain folder's top. */
export async function writeLock(root: string): Promise<{ servers: number; tools: number }> {
  const { definitions } = await loadDefinitions(root, { dirty: true });
  // Only the registry matters here: the rest may not be valid until the lock is written.
  const registry = { ...definitions, workflows: {}, projects: {}, agents: {}, lock: null };
  registry.loadErrors = definitions.loadErrors.filter((e) => e.startsWith("factory/mcp.ts"));
  const invalid = validate(registry);
  if (invalid.length) throw new ValidationError(invalid);

  const lock: McpLock = { servers: {} };
  const errors: string[] = [];
  for (const server of Object.values(definitions.mcp)) {
    try {
      const { locked } = await list(server, root);
      errors.push(...differences(server, locked, locked).map((text) => `MCP server "${server.name}": ${text}`));
      lock.servers[server.name] = locked;
    } catch (error) {
      errors.push(`MCP server "${server.name}": cannot list its tools: ${(error as Error).message}`);
    }
  }
  if (errors.length) throw new ValidationError(errors);
  await writeFile(join(factoryFolder(root), "mcp.lock.json"), `${JSON.stringify(sorted(lock), null, 2)}\n`);
  return { servers: Object.keys(lock.servers).length, tools: Object.values(lock.servers).reduce((n, s) => n + Object.keys(s.tools).length, 0) };
}
