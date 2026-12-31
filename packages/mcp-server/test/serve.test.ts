// Intent: the MCP server piece's done-when list - a real MCP client lists the
// tools in the same order twice, starts a run on a real repository, follows it
// with run_events to its end state, answers a human gate, reads the metrics
// with stats_get and receives the validator's error for a broken definition at a
// named commit - on stdio and on loopback HTTP with a bearer token. And the
// plan's rules for it: protocol 2026-07-28, run_start returns at once, the
// scheduler's limit holds, run resources, and the trace context in _meta.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { diagnose, Engine, LocalExecutor, SqliteJournal, type Executor } from "@conveyor/kernel";
import { conveyor, serveOverHttp } from "@conveyor/mcp-server";
import { appears, clean, commitAll, git, sandbox, write, type Sandbox } from "../../kernel/test/support.ts";
import { answeredComment, waitingPlan } from "../../kernel/test/waiting-plan.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));
const MODERN = "2026-07-28";

const TOOLS = [
  "run_start", "run_get", "run_list", "run_events", "run_cancel", "run_resume", "run_retry", "gate_list", "gate_answer",
  "ticket_link", "ticket_unlink", "ticket_links",
  "workflow_list", "workflow_describe", "definitions_validate", "project_list", "stats_get",
  "now", "find_runs", "run_story", "step_detail", "search_log", "metrics", "guide", "settings",
];

const serveArgs = (box: Sandbox, more: string[]) => [CLI, "serve", "--factory", box.factory, "--data", box.data, ...more];
const env = () => clean() as { [name: string]: string };

async function stdio(t: TestContext, box: Sandbox, more: string[] = []) {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: MODERN } } });
  const transport = new StdioClientTransport({ command: process.execPath, args: serveArgs(box, ["--stdio", ...more]), env: env(), stderr: "pipe" });
  await client.connect(transport);
  t.after(() => client.close());
  return { client, transport };
}

async function call(client: Client, name: string, args: { [k: string]: unknown } = {}, meta?: { [k: string]: string }): Promise<any> {
  const result = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) });
  assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`);
  return result.structuredContent;
}

async function refused(client: Client, name: string, args: { [k: string]: unknown }): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(result.isError, `${name} was accepted`);
  return (result.content as { text: string }[])[0]!.text;
}

/** Polls run_events as a client would, keeping every event, until `until` holds. */
async function follow(client: Client, t: TestContext, runId: string, until: (page: any) => boolean = (page) => page.finished, after = 0) {
  const events: any[] = [];
  for (;;) {
    const page = await call(client, "run_events", { run_id: runId, after_seq: after, limit: 3 });
    events.push(...page.events);
    after = page.next_after_seq;
    if (until(page)) return { events, state: page.state as string, after };
    if (!page.more) await delay(50, undefined, { signal: t.signal });
  }
}

const ticket = (id: string) => ({ id, title: "Trim spaces from slugs", body: "A title with two spaces makes a double dash." });
const start = async (client: Client, project: string, id: string, meta?: { [k: string]: string }) =>
  (await call(client, "run_start", { project, ticket: ticket(id) }, meta)).run_id as string;

test("over stdio a client starts a run, follows it, answers its gate and reads the metrics", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  box.scripts("printf '\\n[Travel](travel.md)\\n' >> index.md");
  const { client } = await stdio(t, box);
  assert.equal(client.getNegotiatedProtocolVersion(), MODERN);
  assert.equal(client.getDiscoverResult()!.supportedVersions.includes(MODERN), true);

  for (let time = 0; time < 2; time++) {
    const { tools } = await client.listTools(undefined, { cacheMode: "refresh" });
    assert.deepEqual(tools.map((tool) => tool.name), TOOLS);
    // The tools for questions about Conveyor only read.
    assert.ok(tools.slice(TOOLS.indexOf("now")).every((tool) => tool.annotations?.readOnlyHint === true));
  }
  const settings = await client.callTool({ name: "settings", arguments: {} });
  assert.match((settings.content as { text: string }[])[0]!.text, /^Settings committed at [0-9a-f]{12}/);
  assert.deepEqual(await call(client, "ticket_links"), { links: [] });
  assert.match(await refused(client, "ticket_link", { ticket: "GRT-2", after: ["GRT-1"] }), /no project with a GitHub or GitLab tracker has ticket "GRT-2"/);
  assert.match(await refused(client, "ticket_unlink", { ticket: "GRT-2", after: ["GRT-1"] }), /no project with a GitHub or GitLab tracker/);
  assert.deepEqual((await call(client, "project_list")).projects.map((p: any) => [p.id, p.workflow]),
    [["greeter", "fix-and-test"], ["handbook", "docs-change"]]);
  assert.deepEqual((await call(client, "workflow_list")).workflows.map((w: any) => [w.id, w.projects]),
    [["agent-change", []], ["docs-change", ["greeter", "handbook"]], ["fix-and-test", ["greeter"]]]);
  assert.deepEqual((await call(client, "workflow_list")).workflows.map((w: any) => [w.id, w.title]),
    [["agent-change", "Agent change"], ["docs-change", "docs-change"], ["fix-and-test", "Fix and test"]]);

  const started = await call(client, "run_start", { project: "handbook", ticket: ticket("HB-7") },
    { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" });
  assert.equal(started.state, "queued");
  const runId = started.run_id as string;
  const first = await follow(client, t, runId, (page) => page.state === "waiting" && !page.more);

  const { gates } = await call(client, "gate_list");
  assert.deepEqual(gates.map((g: any) => [g.run_id, g.step, g.question, g.choices]),
    [[runId, "protect", "Publish the change for Trim spaces from slugs?", ["approve", "reject"]]]);
  const described = await call(client, "workflow_describe", { run_id: runId });
  assert.deepEqual(described.run.position, { step: "protect", status: "waiting", visit: 1, attempt: 1 });
  assert.match(described.mermaid, /\["protect \(human\)<br\/>waiting, [^\]]*\]:::waiting/);

  assert.match(await refused(client, "gate_answer", { run_id: runId, step: "protect", choice: "maybe" }), /is not one of: approve, reject/);
  await call(client, "gate_answer", { run_id: runId, step: "protect", choice: "approve", comment: "looks right" });
  const rest = await follow(client, t, runId, undefined, first.after);
  assert.equal(rest.state, "delivered");
  const events = [...first.events, ...rest.events];
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));
  assert.deepEqual(events.filter((e) => e.type === "step.finished").map((e) => e.step), ["setup", "implement", "verify", "protect", "publish"]);
  assert.equal(events[0].payload.manifest.traceparent, "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");

  const measured = await call(client, "stats_get", { by: ["workflow"] });
  assert.deepEqual(measured.runs.map((r: any) => [r.group.workflow, r.metrics.runs, r.metrics.delivered]), [["docs-change", 1, 1]]);
  assert.deepEqual(measured.steps.map((r: any) => r.group.step), ["implement", "protect", "publish", "setup", "verify"]);

  const read = async (uri: string) => (await client.readResource({ uri })).contents[0] as { text: string };
  assert.equal(JSON.parse((await read(`conveyor://runs/${runId}/manifest`)).text).workflow, "docs-change");
  assert.equal(JSON.parse((await read(`conveyor://runs/${runId}/journal`)).text).length, events.length);
  const log = events.find((e) => e.type === "step.finished" && e.step === "setup").payload.artifacts.log;
  assert.match((await read(`conveyor://runs/${runId}/artifacts/${log}`)).text, /^git version /);
  // An artifact name is a hash, never a path out of the run.
  await assert.rejects(read(`conveyor://runs/${runId}/artifacts/..%2F..%2F..%2Fjournal.sqlite`), /not found/i);
  await assert.rejects(read("conveyor://runs/r-0-00/manifest"), /not found/i);
});

test("workflow_list and workflow_describe show a project's own workflow with its project", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const path = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, {
    "factory/workflows/greeter/careful.ts": 'import { extend } from "@conveyor/kernel";\nimport base from "../fix-and-test.ts";\nexport default extend("greeter-careful", base, {});\n',
    "factory/projects/greeter.ts": readFileSync(path, "utf8").replace(/labels: \{/, 'workflows: ["fix-and-test", "greeter-careful", "docs-change"],\n  labels: { careful: "greeter-careful", '),
  });
  commitAll(box.factory, "feat: greeter's own workflow");
  const { client } = await stdio(t, box);
  assert.deepEqual((await call(client, "workflow_list")).workflows.map((w: any) => [w.id, w.project, w.projects]), [
    ["agent-change", undefined, []], ["docs-change", undefined, ["greeter", "handbook"]],
    ["fix-and-test", undefined, ["greeter"]], ["greeter-careful", "greeter", ["greeter"]],
  ]);
  assert.equal((await call(client, "workflow_describe", { workflow: "greeter-careful", project: "greeter" })).graph.id, "greeter-careful");
  assert.equal((await call(client, "workflow_describe", { workflow: "fix-and-test", project: "handbook" })).graph.id, "fix-and-test");
  assert.match(await refused(client, "workflow_describe", { workflow: "greeter-careful", project: "handbook" }), /workflow "greeter-careful" does not exist/);
  assert.match(await refused(client, "workflow_describe", { workflow: "greeter-careful" }), /workflow "greeter-careful" does not exist/);
});

test("definitions_validate returns the validator's error for a broken definition at a named commit", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const good = git(box.factory, "rev-parse", "HEAD");
  const path = join(box.factory, "factory/projects/handbook.ts");
  write(box.factory, { "factory/projects/handbook.ts": readFileSync(path, "utf8").replace('"docs-change"', '"no-such"') });
  const broken = commitAll(box.factory, "chore: name a workflow that is not there");
  write(box.factory, { "factory/projects/handbook.ts": readFileSync(path, "utf8").replace('"no-such"', '"docs-change"') });
  commitAll(box.factory, "chore: put it back");
  const { client } = await stdio(t, box);

  const result = await call(client, "definitions_validate", { commit: broken });
  assert.deepEqual([result.valid, result.commit], [false, broken]);
  assert.deepEqual(result.errors, ['project "handbook": workflow "no-such" does not exist']);
  assert.deepEqual(await call(client, "definitions_validate", { commit: good }), { valid: true, commit: good, errors: [] });
  assert.match(await refused(client, "run_start", { project: "handbook", ticket: ticket("HB-1"), commit: broken }), /workflow "no-such" does not exist/);
  assert.deepEqual((await call(client, "run_list")).runs, []);

  // As `convey validate` does, it also asks each registered MCP server for its tools.
  write(box.factory, {
    "factory/mcp.ts": 'import { mcpServer } from "@conveyor/kernel";\nexport const tracker = mcpServer("tracker", { command: ["no-such-program"], version: "1", tools: [] });\n',
  });
  const unreachable = await call(client, "definitions_validate", { commit: commitAll(box.factory, "chore: add a server") });
  assert.match(unreachable.errors.join(), /^MCP server "tracker": cannot list its tools: /);
});

test("runs share one limit, a new run starts beside a busy one, and a run can be cancelled", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  // GR-1 blocks in its implement step until it is cancelled; the others pass through.
  box.scripts(`if [ ! -f ../../../held ]; then touch ../../../held; sleep 60; fi`);
  const { client } = await stdio(t, box, ["--concurrency", "2"]);
  const held = await start(client, "greeter", "GR-1");
  await appears(box.data, "held", t.signal);
  const beside = await start(client, "greeter", "GR-2");
  assert.equal((await follow(client, t, beside)).state, "delivered");
  assert.equal((await call(client, "run_get", { run_id: held })).position.step, "implement");

  await call(client, "run_cancel", { run_id: held });
  assert.equal((await follow(client, t, held)).state, "cancelled");
  assert.deepEqual((await call(client, "run_list", { state: "cancelled" })).runs.map((r: any) => r.runId), [held]);
});

// Intent: FOUN-13's run_retry tool and the cap shown in run_list.
test("run_retry goes on with a failed run from its failed step, and run_list shows the daily cap", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  write(box.data, { "broken": "" });
  box.scripts("test ! -e ../../../broken");
  const { client } = await stdio(t, box, ["--daily-cap", "5"]);
  const runId = await start(client, "greeter", "GR-8");
  assert.equal((await follow(client, t, runId)).state, "failed");
  // CNV-155: run_get says why it stopped, as the kernel's diagnosis of the same events does.
  const { diagnosis } = await call(client, "run_get", { run_id: runId });
  const events = (await call(client, "run_events", { run_id: runId, limit: 1000 })).events.map((e: any) => ({ ...e, runId, at: Date.parse(e.at) }));
  assert.deepEqual(diagnose(events), diagnosis);
  assert.match(diagnosis.what[0], /"implement"/);
  assert.ok(diagnosis.fix.some((l: string) => l.includes(`convey retry ${runId}`)), diagnosis.fix.join("\n"));
  assert.match(await refused(client, "run_retry", { run_id: runId, from: "verify" }), /step "verify" has not finished/);
  rmSync(join(box.data, "broken"));
  const retried = await call(client, "run_retry", { run_id: runId });
  assert.deepEqual([retried.reused_steps, retried.from], [2, "implement"]);
  assert.equal((await follow(client, t, runId)).state, "delivered");
  assert.match(await refused(client, "run_retry", { run_id: runId }), /delivered; only a failed or needs_person run can be retried/);
  const listed = await call(client, "run_list");
  assert.deepEqual(listed.daily_cap, { cap_usd: 5, spent_last_24h_usd: 0 });
  assert.equal(listed.runs[0].state, "delivered");
  assert.equal((await call(client, "run_get", { run_id: runId })).diagnosis, undefined, "a delivered run has none");
});

test("with one slot, later runs wait their turn, the most urgent first", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  box.scripts(`if [ ! -f ../../../held ]; then touch ../../../held; sleep 60; fi`);
  const { client } = await stdio(t, box, ["--concurrency", "1"]);
  const held = await start(client, "greeter", "GR-3");
  await appears(box.data, "held", t.signal);
  // Another project, so that only the limit on all runs can hold it back.
  const later = (await call(client, "run_start", { project: "handbook", ticket: { ...ticket("GR-4"), priority: 4 } })).run_id;
  const urgent = (await call(client, "run_start", { project: "greeter", ticket: { ...ticket("GR-6"), priority: 1 } })).run_id;
  await call(client, "run_cancel", { run_id: held });
  // The handbook run stops at its human gate; the others run to their end.
  const at = async (runId: string, type: string) =>
    Date.parse((await follow(client, t, runId, (page) => page.finished || (page.state === "waiting" && !page.more))).events.find((e) => e.type === type).at);
  assert.ok(await at(urgent, "run.started") >= await at(held, "run.finished"));
  assert.ok(await at(later, "run.started") >= await at(urgent, "run.finished"));
});

test("run_resume finishes a run whose server was killed", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  box.scripts(`if [ ! -f ../../../held ]; then touch ../../../held; sleep 60; fi`);
  const first = await stdio(t, box);
  const runId = await start(first.client, "greeter", "GR-5");
  await appears(box.data, "held", t.signal);
  const gone = new Promise<void>((resolve) => (first.client.onclose = () => resolve()));
  process.kill(first.transport.pid!, "SIGKILL");
  await gone;

  const { client } = await stdio(t, box);
  assert.equal((await call(client, "run_resume", { run_id: runId })).state, "running");
  const followed = await follow(client, t, runId);
  assert.equal(followed.state, "delivered");
  assert.ok(followed.events.some((e) => e.type === "step.interrupted" && e.step === "implement"));
});

// A container takes seconds to remove, and the run already reads as waiting by then.
test("a gate is answered, and a run cancelled, while the workspace is still being removed", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const local = new LocalExecutor();
  let remove: () => void;
  let removed: Promise<void>;
  const hold = () => (removed = new Promise<void>((resolve) => (remove = resolve)));
  const executor: Executor = {
    async prepare(run) {
      const workspace = await local.prepare(run);
      workspace.dispose = () => removed;
      return workspace;
    },
  };
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: box.data, executor });
  const server = await serveOverHttp(conveyor({ engine, root: box.factory }), { token: "test-token", port: 0 });
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: MODERN } } });
  const url = new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`);
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: "Bearer test-token" } } }));
  t.after(async () => {
    await client.close();
    server.close();
    await store.close();
  });

  for (const [id, name, args, state] of [
    ["HB-2", "gate_answer", { step: "protect", choice: "approve" }, "delivered"],
    ["HB-3", "run_cancel", {}, "cancelled"],
  ] as const) {
    hold();
    const runId = await start(client, "handbook", id);
    await follow(client, t, runId, (page) => page.state === "waiting" && !page.more);
    const sent = call(client, name, { run_id: runId, ...args });
    // A later call is answered first, so the one above has reached the server.
    await call(client, "gate_list");
    remove!();
    await sent;
    assert.equal((await follow(client, t, runId)).state, state);
  }
});

/** Runs `convey serve` on a free port, and gives the address of its MCP server. */
async function overHttp(t: TestContext, box: Sandbox, more: string[] = []): Promise<URL> {
  const server = spawn(process.execPath, serveArgs(box, ["--port", "0", ...more]), { env: env(), stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => void server.kill());
  let said = "";
  return new Promise<URL>((resolve, reject) => {
    server.stderr!.on("data", (chunk) => (said += chunk));
    server.stdout!.on("data", (chunk) => {
      said += chunk;
      const found = /mcp: (http:\/\/127\.0\.0\.1:\d+\/mcp)\nbearer token: /.exec(said);
      if (found) resolve(new URL(found[1]!));
    });
    server.on("exit", () => reject(new Error(said)));
  });
}

test("over HTTP the server asks for the token and listens on loopback only", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const url = await overHttp(t, box);
  const tokenFile = join(box.data, "mcp-token");
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  const token = readFileSync(tokenFile, "utf8").trim();

  const status = (headers: { [k: string]: string }) => new Promise<number>((resolve, reject) => {
    request(url, { method: "POST", headers }, (response) => resolve(response.resume().statusCode!)).on("error", reject).end("{}");
  });
  const authorization = `Bearer ${token}`;
  assert.equal(await status({}), 401);
  assert.equal(await status({ authorization: "Bearer wrong" }), 401);
  assert.equal(await status({ authorization, host: "evil.example" }), 403);
  assert.equal(await status({ authorization, origin: "http://evil.example" }), 403);
  // The web page shares the port and asks for no token.
  assert.match(await (await fetch(new URL("/", url))).text(), /<html/i);

  // A 2026-07-28 client, and one that opens with initialize, as older clients do.
  for (const [mode, era] of [[{ pin: MODERN }, "modern"], ["legacy", "legacy"]] as const) {
    const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization } } }));
    t.after(() => client.close());
    assert.equal(client.getProtocolEra(), era);
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), TOOLS);
  }
});

// Intent: a defect - the web page opened through Tailscale Serve got 403 "Invalid Host".
test("serve --allow-host answers to that name's page, and keeps /mcp on loopback names", { timeout: 60_000 }, async (t) => {
  const name = "machine.example.ts.net";
  const ask = async (url: URL, path: string, headers: { [k: string]: string }, body?: string) => new Promise<number>((resolve, reject) => {
    request(new URL(path, url), { method: body === undefined ? "GET" : "POST", headers }, (response) => resolve(response.resume().statusCode!)).on("error", reject).end(body);
  });
  const box = sandbox();
  const url = await overHttp(t, box, ["--allow-host", name]);
  const host = `${name}:4680`;
  const origin = `https://${host}`;
  for (const path of ["/", "/metrics.js", "/api/runs", "/api/metrics", "/api/ask"]) {
    assert.equal(await ask(url, path, { host }), 200, path);
    assert.equal(await ask(url, path, { host, origin }), 200, path);
    assert.equal(await ask(url, path, { host: "localhost" }), 200, path);
    assert.equal(await ask(url, path, { host, origin: "https://evil.example" }), 403, `${path} for another site`);
    assert.equal(await ask(url, path, { host, origin: `http://${host}` }), 403, `${path} for http`);
    assert.equal(await ask(url, path, { host: "other.example.ts.net" }), 403, `${path} at another name`);
    assert.equal(await ask(url, path, { host: "localhost", origin }), 403, `${path} at loopback for that name's page`);
  }
  // An empty question gets past the address checks, to 400.
  const json = { "content-type": "application/json" };
  assert.equal(await ask(url, "/api/ask", { host, origin, ...json }, '{"question":""}'), 400);
  assert.equal(await ask(url, "/api/ask", { host, ...json }, '{"question":""}'), 403, "no origin");

  const authorization = `Bearer ${readFileSync(join(box.data, "mcp-token"), "utf8").trim()}`;
  for (const path of ["/mcp", "/mcp?x=1"]) assert.equal(await ask(url, path, { host, authorization }, "{}"), 403, path);
  assert.equal(await ask(url, "/mcp", { host, origin, authorization }, "{}"), 403);
  assert.equal(await ask(url, "/mcp", { origin, authorization }, "{}"), 403);
  assert.equal(await ask(url, "/mcp", {}, "{}"), 401);

  const plain = await overHttp(t, sandbox());
  assert.equal(await ask(plain, "/", { host }), 403, "with no name configured");
});

// CNV-30: gate_answer follows the same protected-files rule as the ticket's routes.
test("gate_answer approving a plan allows the protected files it lists, and nothing in a typed project", { timeout: 60_000 }, async (t) => {
  for (const typed of [false, true]) {
    const box = sandbox();
    const runId = await waitingPlan(box, ["slug.js", ".gitlab-ci.yml"], typed);
    const { client } = await stdio(t, box);
    const answered = await call(client, "gate_answer", { run_id: runId, step: "approve", choice: "approve" });
    assert.deepEqual(answered, { run_id: runId, step: "approve", choice: "approve", ...(!typed && { allowed: [".gitlab-ci.yml"] }) });
    assert.equal(await answeredComment(box, runId), typed ? "" : "allow: .gitlab-ci.yml");
    await client.close();
  }
});

// Intent: CNV-156 - run_get shows the diagnoser's lines a run's journal holds for a cause no rule knows.
test("run_get gives the diagnoser's lines as the diagnosis of an unknown cause", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const runId = "r-mydiag-0c0d0e";
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const manifest = { project: "greeter", workflow: "fix-and-test", definitions: { commit: null, pinned: false, hash: "x" }, ticket: { id: "GR-60", title: "t" }, baseCommit: "0".repeat(40) };
  const what = ["The script ran out of widgets."];
  const fix = ["Give it more widgets, then retry the run."];
  await store.append(runId, { type: "run.manifest", payload: { manifest } });
  await store.append(runId, { type: "step.finished", step: "implement", attempt: 1, payload: { visit: 1, final: true, kind: "command", status: "error", output: null, error: "frobnicator ran dry", errorClass: "engine" } });
  await store.append(runId, { type: "run.diagnosed", payload: { what, fix, model: "claude-sonnet-5-5", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.001, turns: 1 } } });
  await store.append(runId, { type: "run.finished", payload: { state: "failed", reason: 'step "implement" could not run', routed: true } });
  store.close?.();
  const { client } = await stdio(t, box);
  const { diagnosis } = await call(client, "run_get", { run_id: runId });
  assert.deepEqual(diagnosis, { what, fix });
  const events = (await call(client, "run_events", { run_id: runId, limit: 1000 })).events.map((e: any) => ({ ...e, runId, at: Date.parse(e.at) }));
  assert.deepEqual(diagnose(events), diagnosis);
});
