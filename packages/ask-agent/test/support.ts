// The Ask address on a loopback port, over recordings of real runs.
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { askService, type AskOptions, type AskService } from "@conveyor/ask-agent";
import { ALL, recording, replayed } from "../../ask/test/recordings.ts";

export const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

export interface Line { type: string; [key: string]: any }

export async function serving(options: Omit<AskOptions, "source">) {
  const records = await replayed(ALL.map(recording));
  const ask: AskService = askService({ source: { ...records, root: ROOT }, ...options });
  const server = createServer((request, response) => void ask.handle(request, response));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** A request with exactly these headers: fetch would not let a test set Host. */
  const send = (path: string, body?: unknown, headers: { [name: string]: string } = {}, method = "POST") =>
    new Promise<{ status: number; text: string; lines: Line[]; body: any }>((resolve, reject) => {
      const sent = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
      const request = httpRequest(`http://${host}${path}`, {
        method, headers: { host, origin: `http://${host}`, "content-type": "application/json", ...headers },
      }, (response: IncomingMessage) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => {
          const streamed = String(response.headers["content-type"]).startsWith("application/x-ndjson");
          resolve({
            status: response.statusCode!, text,
            lines: streamed ? text.trim().split("\n").map((l) => JSON.parse(l) as Line) : [],
            body: streamed || !text ? null : JSON.parse(text),
          });
        });
      });
      request.on("error", reject);
      request.end(sent);
    });

  const close = async () => {
    await ask.close();
    server.closeAllConnections();
    server.close();
  };
  return { ...records, ask, host, send, close };
}
