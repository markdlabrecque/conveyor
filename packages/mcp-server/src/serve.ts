// The two transports. stdio serves the one client that started the process;
// HTTP listens on the loopback address only and asks for a bearer token.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type RequestListener, type Server } from "node:http";
import { dirname } from "node:path";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { pageOrigin } from "@conveyor/kernel";
import type { Conveyor } from "./conveyor.ts";
import { createServer } from "./server.ts";

export function serveOverStdio(conveyor: Conveyor): void {
  // stdout carries the protocol, and a definition file may print while it loads.
  console.log = console.info = console.debug = console.error;
  serveStdio(() => createServer(conveyor), { onerror: (error) => console.error(`mcp: ${error.message}`) });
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
  /** Answers every path but /mcp, without the token. It gets only requests made to a loopback name or to `allowHost`. */
  other?: RequestListener;
  /** One more name `other` is reached by, over https through a proxy on this computer. /mcp never answers to it. */
  allowHost?: string | null;
}

export async function serveOverHttp(conveyor: Conveyor, options: HttpOptions): Promise<Server> {
  if (!options.token) throw new Error("serving over HTTP takes a bearer token");
  const mcp = toNodeHandler(createMcpHandler(() => createServer(conveyor), { onerror: (error) => console.error(`mcp: ${error.message}`) }));
  const host = localhostHostValidation();
  const origin = localhostOriginValidation();
  const expected = digest(`Bearer ${options.token}`);
  const server = createHttpServer((request, response) => {
    const path = request.url?.split("?")[0];
    // The extra name reaches the other addresses only, and only from its own page.
    const page = pageOrigin(request.headers.host, options.allowHost);
    if (options.other && path !== "/mcp" && page?.startsWith("https:")) {
      if (request.headers.origin === undefined || request.headers.origin === page) return void options.other(request, response);
      response.writeHead(403).end("another site's page may not ask\n");
      return;
    }
    // Each of these answers the request itself when it refuses it.
    if (!host(request, response) || !origin(request, response)) return;
    if (path !== "/mcp") {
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
