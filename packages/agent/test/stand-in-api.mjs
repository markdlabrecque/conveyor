// Plays the model API on the proxy's outside network. It answers each request
// with the next entry of the script, in the API's streaming form, and keeps what
// it was asked. Claude Code, the proxy and the container are the real ones.
import { createServer } from "node:http";

const script = JSON.parse(process.env.SCRIPT);
let n = 0;
const seen = [];

createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const json = (value) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  if (request.url === "/seen") return json(seen);
  if (!request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) return json({ input_tokens: 10 });
  const asked = JSON.parse(body);
  seen.push({ authorization: request.headers.authorization ?? null, userAgent: request.headers["user-agent"] ?? null, body: asked });
  const turn = script[Math.min(n++, script.length - 1)];
  if (turn.hang) return;
  // An error the way the model API answers one: a status, its headers and the error body.
  if (turn.status) {
    response.writeHead(turn.status, { "content-type": "application/json", ...turn.headers });
    return response.end(JSON.stringify({ type: "error", error: { type: turn.type ?? "api_error", message: turn.message ?? "stand-in error" } }));
  }
  const content = [turn.tool ? { type: "tool_use", id: `toolu_${n}`, name: turn.tool, input: turn.input } : { type: "text", text: turn.text }];
  const usage = { input_tokens: 1000, output_tokens: 100 };
  const stop = turn.tool ? "tool_use" : "end_turn";
  const message = { id: `msg_${n}`, type: "message", role: "assistant", model: asked.model, content, stop_reason: stop, stop_sequence: null, usage };
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (data) => response.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  send({ type: "message_start", message: { ...message, content: [], stop_reason: null } });
  const [block] = content;
  send({ type: "content_block_start", index: 0, content_block: turn.tool ? { ...block, input: {} } : { type: "text", text: "" } });
  send({ type: "content_block_delta", index: 0, delta: turn.tool ? { type: "input_json_delta", partial_json: JSON.stringify(turn.input) } : { type: "text_delta", text: turn.text } });
  send({ type: "content_block_stop", index: 0 });
  send({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage });
  send({ type: "message_stop" });
  response.end();
}).listen(8080);
