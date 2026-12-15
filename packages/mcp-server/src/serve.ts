// The two transports. stdio serves the one client that started the process;
// HTTP listens on the loopback address only and asks for a bearer token.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type RequestListener, type Server } from "node:http";
import { dirname } from "node:path";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Foundry } from "./foundry.ts";
import { createServer } from "./server.ts";

export function serveOverStdio(foundry: Foundry): void {
  // stdout carries the protocol, and a definition file may print while it loads.
  console.log = console.info = console.debug = console.error;
  serveStdio(() => createServer(foundry), { onerror: (error) => console.error(`mcp: ${error.message}`) });
}

/** The token in the file, made on first use so that a client's configuration stays good. */
export async function bearerToken(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, `${randomBytes(32).toString("base64url")}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const token = (await readFile(path, "utf8")).trim();
  if (!token) throw new Error(`${path} is empty; delete it to make a new token`);
  return token;
}

const digest = (text: string) => createHash("sha256").update(text).digest();

export interface HttpOptions {
  token: string;
  port: number;
  /** Answers every path but /mcp, without the token. It gets only requests made to a loopback name. */
  other?: RequestListener;
}

export async function serveOverHttp(foundry: Foundry, options: HttpOptions): Promise<Server> {
  if (!options.token) throw new Error("serving over HTTP takes a bearer token");
  const mcp = toNodeHandler(createMcpHandler(() => createServer(foundry), { onerror: (error) => console.error(`mcp: ${error.message}`) }));
  const host = localhostHostValidation();
  const origin = localhostOriginValidation();
  const expected = digest(`Bearer ${options.token}`);
  const server = createHttpServer((request, response) => {
    // Each of these answers the request itself when it refuses it.
    if (!host(request, response) || !origin(request, response)) return;
    if (request.url?.split("?")[0] !== "/mcp") {
      if (options.other) return void options.other(request, response);
      response.writeHead(404).end("the MCP endpoint is /mcp\n");
      return;
    }
    if (!timingSafeEqual(digest(request.headers.authorization ?? ""), expected)) {
      response.writeHead(401, { "www-authenticate": "Bearer" }).end("a bearer token is needed\n");
      return;
    }
    void mcp(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  return server;
}
