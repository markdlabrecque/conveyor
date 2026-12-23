// Intent: the sandbox's done-when "direct egress fails, an allowlisted host
// answers and another host is refused" in the mode the plan's answer chose,
// allowlist during setup only; the model route that adds the credential outside
// the container; "two runs at once cannot see each other's workspace or network".
// The allowlisted host is the real npm registry.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DockerExecutor } from "@conveyor/sandbox";
import { docker, objects, outputs, runGraph, runSpec, sandbox, step, useEnvironment } from "./support.ts";

/** Prints what happens to each way out, one per line. */
const probe = (direct: [string, number][]) => `cat > /tmp/probe.mjs <<'PROBE'
import { lookup } from "node:dns/promises";
import { request } from "node:http";
import { connect } from "node:net";
const say = async (name, work) => console.log(name, await work().then(String, () => "failed"));
const get = (url) => async () => (await fetch(url, { signal: AbortSignal.timeout(20000) })).status;
const dial = (host, port) => () => new Promise((resolve, reject) => {
  const socket = connect({ host, port, timeout: 3000 }, () => { socket.destroy(); resolve("connected"); });
  socket.on("error", reject);
  socket.on("timeout", () => { socket.destroy(); reject(); });
});
await say("allowed", get("https://registry.npmjs.org/"));
await say("other", get("https://example.com/"));
// A client that hands the proxy the whole address, without a tunnel.
const plain = (url) => () => new Promise((resolve, reject) => {
  request({ host: "conveyor-proxy", port: 3128, path: url, headers: { host: new URL(url).host } }, (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject).end();
});
await say("plain-other", plain("http://example.com/"));
await say("tunnel-other", get("http://example.com/"));
// On the list, and it points inwards.
await say("inward", plain("http://localhost/"));
await say("resolve", async () => (await lookup("example.com")).address);
await say("internet", dial("1.1.1.1", 443));
for (const [host, port] of ${JSON.stringify(direct)}) await say("host:" + host, dial(host, port));
PROBE
node /tmp/probe.mjs`;

test("setup reaches the allowlist and nothing else; steps reach nothing", async (t) => {
  // A service on this computer, listening on every address it has.
  const server = createServer((_, response) => response.end("host"));
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  t.after(() => void server.close());
  const port = (server.address() as { port: number }).port;
  const addresses = Object.values(networkInterfaces()).flat()
    .filter((a) => a!.family === "IPv4" && !a!.internal).map((a): [string, number] => [a!.address, port]);
  assert.ok(addresses.length, "this computer has an address to try");

  const box = sandbox();
  useEnvironment(box, {
    image: "node:24-slim", egress: ["npm", "localhost"],
    setup: [`${probe(addresses)} > /home/conveyor/setup-probe`, "(sleep 600 >/dev/null 2>&1 &)"],
  });
  const run = runGraph(box, { setup: step("cat /home/conveyor/setup-probe"), later: step(probe(addresses)) });
  assert.equal(run.state, "delivered", run.err);
  const out = await outputs(box, run.id);
  const hosts = addresses.map(([address]) => `host:${address} failed`);
  assert.deepEqual(out.setup!.output.split("\n"), ["allowed 200", "other failed", "plain-other 403", "tunnel-other failed", "inward 403", "resolve failed", "internet failed", ...hosts]);
  assert.deepEqual(out.later!.output.split("\n"), ["allowed failed", "other failed", "plain-other 403", "tunnel-other failed", "inward 403", "resolve failed", "internet failed", ...hosts]);

  const log = readFileSync(join(box.data, "runs", run.id, "egress.log"), "utf8");
  assert.match(log, /"kind":"connect","host":"registry\.npmjs\.org","port":443,"allowed":true/);
  assert.match(log, /"kind":"connect","host":"example\.com","port":443,"allowed":false/);
});

test("an internal network gives this computer no address on it", async (t) => {
  const box = sandbox();
  const runId = `gateway-${process.pid}`;
  const workspace = await new DockerExecutor().prepare(runSpec(box, runId));
  t.after(() => workspace.dispose());
  const config = JSON.parse(docker("network", "inspect", "--format", "{{json .IPAM.Config}}", `conveyor-${runId}-internal`)) as { Gateway?: string }[];
  assert.deepEqual(config.map((c) => c.Gateway), [undefined]);
});

const SECRET = "sk-stand-in-91f4a2";
const UPSTREAM = `require("http").createServer((q, r) => r.end(JSON.stringify({ path: q.url, authorization: q.headers.authorization ?? null, key: q.headers["x-api-key"] ?? null }))).listen(8080)`;

test("the model route opens for a token and adds the credential outside the container", async (t) => {
  const box = sandbox();
  const runId = `model-${process.pid}`;
  const executor = new DockerExecutor({ model: { upstream: "http://stand-in:8080", header: "authorization", value: SECRET } });
  const workspace = await executor.prepare(runSpec(box, runId));
  const standIn = `stand-in-${process.pid}`;
  t.after(async () => {
    docker("rm", "--force", standIn);
    await workspace.dispose();
  });
  // The API is played by a small server on the proxy's outside network.
  docker("run", "--detach", "--name", standIn, "--network", `conveyor-${runId}-external`, "--network-alias", "stand-in", "node:24-slim", "node", "-e", UPSTREAM);
  const signal = AbortSignal.timeout(90_000);

  const call = async (token: string, path = "/v1/messages") => (await workspace.run(
    `node -e 'fetch(process.argv[1], { method: "POST", headers: { authorization: "Bearer " + process.argv[2] } }).then(async (r) => console.log(r.status, await r.text()))' http://conveyor-proxy:3128${path} '${token}'`,
    signal,
  )).output.trim();

  assert.match(await call("guess"), /^403 /);
  const route = await workspace.openModelRoute();
  const token = route.env.CLAUDE_CODE_OAUTH_TOKEN!;
  assert.equal(route.env.ANTHROPIC_BASE_URL, "http://conveyor-proxy:3128");
  assert.equal(await call(token), `200 {"path":"/v1/messages","authorization":"Bearer ${SECRET}","key":null}`);
  assert.match(await call("guess"), /^403 /);
  assert.match(await call(token, "/v1/files"), /^403 /);
  assert.match(await call(token, "/v1/messages/..%2ffiles"), /^403 /);
  await route.close();
  assert.match(await call(token), /^403 /);

  const seen = await workspace.run("env; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'", signal);
  assert.match(seen.output, /HTTPS_PROXY=/);
  assert.doesNotMatch(seen.output, new RegExp(SECRET));
});

test("two runs at once cannot see each other's workspace or network", async (t) => {
  const box = sandbox();
  const executor = new DockerExecutor();
  const ids = [`one-${process.pid}`, `two-${process.pid}`];
  const [one, two] = await Promise.all(ids.map((id) => executor.prepare(runSpec(box, id))));
  t.after(() => Promise.all([one!.dispose(), two!.dispose()]));
  const signal = AbortSignal.timeout(90_000);

  await one!.run("echo mine > /workspace/only-one", signal);
  assert.equal((await two!.run("cat /workspace/only-one", signal)).exitCode, 1);

  await one!.run(`node -e 'require("http").createServer((q, r) => r.end("one")).listen(8000)' >/dev/null 2>&1 & sleep 1`, signal);
  const address = (container: string, network: string) => docker("inspect", "--format", `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, container);
  const targets: [string, number][] = [
    [address(one!.container, `conveyor-${ids[0]}-internal`), 8000],
    [address(`conveyor-${ids[0]}-proxy`, `conveyor-${ids[0]}-internal`), 3128],
    [address(`conveyor-${ids[0]}-proxy`, `conveyor-${ids[0]}-external`), 3128],
    [one!.container, 8000],
  ];
  const dial = (host: string, port: number) =>
    `node -e 'const s = require("net").connect({ host: "${host}", port: ${port}, timeout: 3000 }, () => process.exit(0)); s.on("error", () => process.exit(1)); s.on("timeout", () => process.exit(1))'`;
  assert.equal((await one!.run(dial("127.0.0.1", 8000), signal)).exitCode, 0, "run one's server is up");
  for (const [host, port] of targets) assert.equal((await two!.run(dial(host, port), signal)).exitCode, 1, `${host}:${port}`);

  await Promise.all([one!.dispose(), two!.dispose()]);
  assert.deepEqual(ids.flatMap(objects), []);
});
