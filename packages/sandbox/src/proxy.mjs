// The egress proxy, the only way out of a run's internal network. It runs alone
// in its own container, from this file's text, with Node's own modules only.
//
// It refuses everything until the engine says otherwise, over a control port
// that only the proxy container itself can reach:
//   hosts - the names that may be reached now (open during setup, then empty)
//   open  - true lets any public host through on ports 80 and 443, for one step of a shared
//           workflow; false closes it again. Inward and private addresses stay refused.
//   model - the one-time token that opens the model route, or null
//   drain - hand over the telemetry held since the last drain
//
// Behind the same token, OTLP posts are held here until the engine takes them,
// so a run's telemetry needs no way out of its own.
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect, isIP } from "node:net";

let hosts = new Set();
let anyHost = false;
let token = null;
const open = new Set();
let telemetry = [];
let held = 0;
const HELD_MAX = 16 * 1024 * 1024;
const upstream = process.env.CONVEYOR_UPSTREAM ? new URL(process.env.CONVEYOR_UPSTREAM) : null;
const header = process.env.CONVEYOR_HEADER_NAME;
const credential = process.env.CONVEYOR_HEADER_VALUE;

const log = (entry) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));

const inside = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) inside.addSubnet(address, prefix);
// An IPv4-mapped IPv6 address (::ffff:10.0.0.1) is checked against the IPv4 ranges above by BlockList itself; a
// ::ffff:0:0/96 range here would refuse every IPv4 address.
for (const [address, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) inside.addSubnet(address, prefix, "ipv6");

/** Marks a decision made while any host may be reached, so that egress.log shows what the opening reached. */
const opened = (allowed) => (allowed && anyHost ? { open: true } : {});

/** The address to connect to, or null. An allowed name that points inwards is refused. */
async function outside(host) {
  host = host.replace(/^\[(.*)\]$/, "$1");
  const allowed = () => hosts.has(host) || anyHost;
  if (!allowed()) return null;
  const found = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true }).catch(() => []);
  // The opening may have closed while the name was looked up.
  if (!allowed() || !found.length || found.some((a) => inside.check(a.address, a.family === 6 ? "ipv6" : "ipv4"))) return null;
  return (found.find((a) => a.family === 4) ?? found[0]).address;
}

function track(kind, ...sockets) {
  for (const socket of sockets) {
    const entry = { kind, socket };
    open.add(entry);
    socket.once("close", () => open.delete(entry));
  }
}

const hopByHop = /^(connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade)$/i;
const forwardable = (headers) => Object.fromEntries(Object.entries(headers).filter(([name]) => !hopByHop.test(name)));
const refuse = (response, status, text) => response.writeHead(status, { "content-type": "text/plain" }).end(`${text}\n`);

// Said in the answer and the log when a connection fails. It is how the engine knows the model was not reached.
const UNREACHABLE = "Conveyor could not reach the model";

function relay(kind, send, options, incoming, response) {
  const outgoing = send(options, (answer) => {
    response.writeHead(answer.statusCode, forwardable(answer.headers));
    answer.pipe(response);
  });
  outgoing.on("error", (error) => {
    // The connection's own error, such as a failed lookup. It names a host or an address, never what was sent.
    const reason = error.code && !error.message.includes(error.code) ? `${error.code}: ${error.message}` : error.message;
    log({ kind: `${kind}-error`, error: reason });
    if (response.headersSent) return response.destroy();
    if (kind !== "model") return refuse(response, 502, "the other side did not answer");
    // In the model API's own form, so that Claude Code repeats the message.
    response.writeHead(502, { "content-type": "application/json" })
      .end(JSON.stringify({ type: "error", error: { type: "api_error", message: `${UNREACHABLE}: ${reason}` } }));
  });
  incoming.pipe(outgoing);
}

async function forward(incoming, response) {
  let url;
  try {
    url = new URL(incoming.url);
  } catch {
    return refuse(response, 400, "bad request");
  }
  const address = url.protocol === "http:" && (url.port === "" || url.port === "80") ? await outside(url.hostname) : null;
  log({ kind: "http", host: url.hostname, port: Number(url.port || 80), allowed: address !== null, ...opened(address !== null) });
  if (!address) return refuse(response, 403, `${url.hostname} is not allowed`);
  track("egress", incoming.socket);
  relay("http", httpRequest, {
    host: address, port: 80, method: incoming.method, path: url.pathname + url.search,
    headers: { ...forwardable(incoming.headers), host: url.host },
  }, incoming, response);
}

const shownToken = (incoming) => incoming.headers["x-api-key"] ?? incoming.headers.authorization?.replace(/^Bearer /, "");

async function collect(path, incoming, response) {
  if (token === null || shownToken(incoming) !== token) return refuse(response, 403, "the telemetry route is closed to this request");
  const chunks = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.length;
    if (held + size > HELD_MAX) return refuse(response, 413, "too much telemetry");
    chunks.push(chunk);
  }
  held += size;
  telemetry.push({ path, type: incoming.headers["content-type"] ?? "application/json", body: Buffer.concat(chunks).toString("base64") });
  response.writeHead(200, { "content-type": "application/json" }).end("{}");
}

/** The model API. The caller shows the step's token; the credential is added here. */
function model(incoming, response) {
  const shown = shownToken(incoming);
  // Only the normalized path is checked and sent on. Appended to a fixed origin, it cannot name another host.
  const { pathname: path, search } = new URL(`http://proxy${incoming.url}`);
  if (incoming.method === "POST" && /^\/v1\/(traces|metrics|logs)$/.test(path)) return void collect(path, incoming, response).catch(() => response.destroy());
  const allowed = token !== null && shown === token && (path === "/v1/messages" || path === "/v1/messages/count_tokens");
  log({ kind: "model", path, allowed });
  if (!allowed) return refuse(response, 403, "the model route is closed to this request");
  if (!upstream || !credential) return refuse(response, 503, "no model credential is configured");
  const headers = forwardable(incoming.headers);
  delete headers["x-api-key"];
  delete headers.authorization;
  headers.host = upstream.host;
  headers[header] = credential;
  track("model", incoming.socket);
  relay("model", upstream.protocol === "https:" ? httpsRequest : httpRequest, {
    hostname: upstream.hostname, port: upstream.port || undefined, method: incoming.method, path: path + search, headers,
  }, incoming, response);
}

const proxy = createServer((incoming, response) => {
  incoming.on("error", () => {});
  void (incoming.url.startsWith("/") ? model(incoming, response) : forward(incoming, response));
});

proxy.on("connect", async (incoming, client, head) => {
  client.on("error", () => {});
  const at = incoming.url.lastIndexOf(":");
  const host = incoming.url.slice(0, at).toLowerCase();
  const port = Number(incoming.url.slice(at + 1));
  // Some clients tunnel plain HTTP too.
  const address = port === 443 || port === 80 ? await outside(host) : null;
  log({ kind: "connect", host, port, allowed: address !== null, ...opened(address !== null) });
  if (!address) return client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  const server = connect(port, address, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    server.write(head);
    server.pipe(client);
    client.pipe(server);
  });
  track("egress", client, server);
  server.on("error", () => client.destroy());
  client.on("close", () => server.destroy());
  server.on("close", () => client.destroy());
});

/** Closing an opening also drops what is still connected through it. */
function drop(kind) {
  for (const entry of open) if (entry.kind === kind) entry.socket.destroy();
}

const control = createServer(async (incoming, response) => {
  let body = "";
  for await (const chunk of incoming) body += chunk;
  const change = body ? JSON.parse(body) : {};
  if (change.hosts) {
    hosts = new Set(change.hosts);
    drop("egress");
  }
  if (typeof change.open === "boolean") {
    anyHost = change.open;
    drop("egress");
  }
  if (change.model !== undefined) {
    token = change.model;
    drop("model");
  }
  if (change.drain) {
    const out = JSON.stringify(telemetry);
    telemetry = [];
    held = 0;
    return response.end(out);
  }
  response.end("ok");
});

proxy.listen(Number(process.env.CONVEYOR_PROXY_PORT || 3128), "0.0.0.0", () => control.listen(Number(process.env.CONVEYOR_CONTROL_PORT || 9000), "127.0.0.1"));
