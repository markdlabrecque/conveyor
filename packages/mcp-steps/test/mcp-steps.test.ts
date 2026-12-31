// Intent: the plan's piece 4 - "a workflow's mcp step calls a tool and the flow
// branches on its typed result; a changed tool schema without a new lock is
// refused by validation; a tool outside the allowed list is refused", with a
// small server kept here and one published server - and its rules: a version
// pin, `convey mcp lock`, and the lock file's hash in the run manifest.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hashOf, loadDefinitions, SqliteJournal, type McpServer } from "@conveyor/kernel";
import { McpSteps } from "@conveyor/mcp-steps";
import { clean, commitAll, runsIn, sandbox, write, type Sandbox } from "../../kernel/test/support.ts";

const TRACKER = fileURLToPath(new URL("tracker-server.ts", import.meta.url));
/** The published reference server, pinned in this package.json. It reports 2.0.0 itself. */
const EVERYTHING = fileURLToPath(import.meta.resolve("@modelcontextprotocol/server-everything/dist/index.js"));

const tracker = (extra: string[] = [], allowed = ["triage"], version = "1.2.0") =>
  `export const tracker = mcpServer("tracker", ${JSON.stringify({ command: ["node", TRACKER, ...extra], version, tools: allowed })});\n`;
const everything = `export const everything = mcpServer("everything", ${JSON.stringify({
  command: ["node", EVERYTHING], version: "2.0.0", tools: ["get-structured-content", "echo"],
})});\n`;
const registry = (...servers: string[]) => `import { mcpServer } from "@conveyor/kernel";\n${servers.join("")}`;

const workflow = (id: string, steps: string, flow: string) =>
  `import { branch, command, mcpTool, stop, workflow } from "@conveyor/kernel";\nexport default workflow("${id}", { steps: ${steps}, flow: ${flow} });\n`;

/** The greeter project, with its workflow replaced by one that calls MCP tools. */
function factory(files: { [path: string]: string }): Sandbox {
  const box = sandbox();
  write(box.factory, {
    "factory/projects/greeter.ts": `import { project } from "@conveyor/kernel";\nexport default project("greeter", { repo: "../greeter", environment: "node-24", gates: [{ name: "test", run: "true" }], workflow: "triaged" });\n`,
    ...files,
  });
  return box;
}

const triaged = workflow("triaged", `{
  triage: mcpTool("tracker", "triage", { args: { title: "{{ticket.title}}" }, timeout: "30s" }),
  urgent: command("echo urgent", { timeout: "30s" }),
  later: command("echo later", { timeout: "30s" }),
}`, `["triage", branch("triage.severity", { high: ["urgent"], low: ["later"] })]`);

function lockAndCommit(box: Sandbox): void {
  const locked = box.cli(["mcp", "lock"]);
  assert.equal(locked.code, 0, locked.err);
  commitAll(box.factory, "feat: add MCP servers");
}

async function events(box: Sandbox, runId: string) {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  try {
    return await store.events(runId);
  } finally {
    await store.close();
  }
}

async function run(box: Sandbox, title: string) {
  const ticket = join(box.base, "ticket.json");
  writeFileSync(ticket, JSON.stringify({ id: "GR-1", title }));
  const result = box.cli(["run", "--project", "greeter", "--ticket", ticket]);
  const [first] = runsIn(result.out);
  assert.ok(first, result.err + result.out);
  const all = await events(box, first.id);
  const finished = all.filter((e) => e.type === "step.finished");
  return { state: first.state, manifest: all[0]!.payload.manifest, finished };
}

test("an mcp step calls a tool with templated arguments and the flow branches on its typed result", async () => {
  const box = factory({ "factory/mcp.ts": registry(tracker()), "factory/workflows/triaged.ts": triaged });
  lockAndCommit(box);
  const lockFile = JSON.parse(readFileSync(join(box.factory, "factory/mcp.lock.json"), "utf8"));
  // The lock holds every tool the server lists, allowed or not.
  assert.deepEqual(Object.keys(lockFile.servers.tracker.tools), ["close_issue", "triage"]);
  assert.match(box.cli(["validate"]).out, /^valid:/);

  const crash = await run(box, "Slug crash on spaces");
  assert.equal(crash.state, "delivered");
  assert.deepEqual(crash.finished.map((e) => e.step), ["triage", "urgent"]);
  assert.deepEqual(crash.finished[0]!.payload.output, { severity: "high" });
  assert.equal(crash.manifest.mcpLockHash, hashOf(lockFile));

  assert.deepEqual((await run(box, "Typo in a heading")).finished.map((e) => e.step), ["triage", "later"]);
});

test("a published server's tool is called and its typed result branched on", async () => {
  const box = factory({
    "factory/mcp.ts": registry(everything),
    "factory/workflows/triaged.ts": workflow("triaged", `{
      weather: mcpTool("everything", "get-structured-content", { args: { location: "{{ticket.title}}" }, timeout: "30s" }),
      said: mcpTool("everything", "echo", { args: { message: "it is {{weather.conditions}}" }, timeout: "30s" }),
      wet: command("echo wet", { timeout: "30s" }),
    }`, `["weather", branch("weather.conditions", { "Light rain / drizzle": ["wet", "said"] }, { else: [stop("needs_person")] })]`),
  });
  lockAndCommit(box);

  const chicago = await run(box, "Chicago");
  assert.equal(chicago.state, "delivered");
  assert.deepEqual(chicago.finished.map((e) => e.step), ["weather", "wet", "said"]);
  assert.equal(typeof chicago.finished[0]!.payload.output.temperature, "number");
  // A tool with no output schema hands on its text.
  assert.deepEqual(chicago.finished[2]!.payload.output, { text: "Echo: it is Light rain / drizzle" });

  assert.equal((await run(box, "New York")).state, "needs_person");
});

test("a changed tool schema without a new lock is refused by validation and before a run", async () => {
  const box = factory({ "factory/mcp.ts": registry(tracker()), "factory/workflows/triaged.ts": triaged });
  lockAndCommit(box);
  write(box.factory, { "factory/mcp.ts": registry(tracker(["--changed"])) });
  commitAll(box.factory, "chore: move to the next server");

  const validated = box.cli(["validate"]);
  assert.equal(validated.code, 1);
  assert.match(validated.err, /MCP server "tracker": tool "triage" has a different schema from the lock/);
  const ran = box.cli(["run", "--project", "greeter", "--ticket", box.ticket("GR-1")]);
  assert.equal(ran.code, 1);
  assert.match(ran.err, /tool "triage" has a different schema from the lock/);
  assert.equal(runsIn(ran.out).length, 0);

  lockAndCommit(box);
  assert.equal(box.cli(["validate"]).code, 0);
});

test("a server that is not at its pinned version is refused", () => {
  const box = factory({ "factory/mcp.ts": registry(tracker([], ["triage"], "1.1.0")), "factory/workflows/triaged.ts": triaged });
  const locked = box.cli(["mcp", "lock"]);
  assert.equal(locked.code, 1);
  assert.match(locked.err, /reports version "1\.2\.0", not the pinned "1\.1\.0"/);
  assert.equal(existsSync(join(box.factory, "factory/mcp.lock.json")), false);
});

test("a tool outside the allowed list is refused, by validation and by the call itself", async () => {
  const box = factory({ "factory/mcp.ts": registry(tracker()), "factory/workflows/triaged.ts": triaged });
  const calls = join(box.base, "calls.log");
  write(box.factory, {
    "factory/mcp.ts": registry(tracker([`--calls=${calls}`])),
    "factory/workflows/closing.ts": workflow("closing", `{ close: mcpTool("tracker", "close_issue", { args: { id: "{{ticket.id}}" }, timeout: "30s" }) }`, `["close"]`),
  });
  lockAndCommit(box);
  const validated = box.cli(["validate"]);
  assert.equal(validated.code, 1);
  assert.match(validated.err, /step "close" calls tool "close_issue", which "tracker" does not allow/);

  const { definitions } = await loadDefinitions(box.factory);
  const call = new McpSteps({ cwd: box.factory }).call({
    server: definitions.mcp.tracker as McpServer, lock: definitions.lock, tool: "close_issue", args: { id: "GR-1" },
    signal: AbortSignal.timeout(30_000), traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
  } as unknown as Parameters<McpSteps["call"]>[0]);
  await assert.rejects(call, /"close_issue" of MCP server "tracker" is not in the server's allowed tools/);
  assert.equal(existsSync(calls), false);
});

test("a server that changes after its run was created is not called", async () => {
  const box = factory({});
  const flag = join(box.base, "next-release");
  // The same command in both releases: only the file beside it says which one answers.
  const wrapper = join(box.base, "server.mjs");
  writeFileSync(wrapper, `import { existsSync } from "node:fs";
if (existsSync(${JSON.stringify(flag)})) process.argv.push("--changed");
await import(${JSON.stringify(TRACKER)});
`);
  write(box.factory, {
    "factory/mcp.ts": registry(`export const tracker = mcpServer("tracker", ${JSON.stringify({ command: ["node", wrapper], version: "1.2.0", tools: ["triage"] })});\n`),
    "factory/workflows/triaged.ts": workflow("triaged", `{
      wait: command(${JSON.stringify(`touch '${flag}'`)}, { timeout: "30s" }),
      triage: mcpTool("tracker", "triage", { args: { title: "{{ticket.title}}" }, timeout: "30s" }),
    }`, `["wait", "triage"]`),
  });
  lockAndCommit(box);
  const result = await run(box, "Slug crash on spaces");
  assert.equal(result.state, "failed");
  assert.match(result.finished[1]!.payload.error, /no longer matches factory\/mcp\.lock\.json/);
});

test("a server is reached by url", async (t) => {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
  const server = spawn(process.execPath, [EVERYTHING, "streamableHttp"], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => server.kill());
  await new Promise<void>((resolve, reject) => {
    server.stderr.on("data", (chunk) => { if (String(chunk).includes(`listening on port ${port}`)) resolve(); });
    server.on("exit", (code) => reject(new Error(`the server exited with ${code}`)));
  });
  const box = factory({
    "factory/mcp.ts": registry(`export const everything = mcpServer("everything", ${JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, version: "2.0.0", tools: ["echo"] })});\n`),
    "factory/workflows/triaged.ts": workflow("triaged", `{ said: mcpTool("everything", "echo", { args: { message: "{{ticket.id}}" }, timeout: "30s" }) }`, `["said"]`),
  });
  lockAndCommit(box);
  assert.deepEqual((await run(box, "Say it")).finished[0]!.payload.output, { text: "Echo: GR-1" });
});

test("mcp lock writes mcp.lock.json at the top of a plain factory folder, with nothing to commit", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "mcp-plain-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const plain = join(tmp, "plain");
  mkdirSync(plain);
  writeFileSync(join(plain, "mcp.ts"), registry(tracker()));
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url)), ...args,
    "--factory", plain, "--data", join(tmp, "data")], { encoding: "utf8", env: { ...clean(), CONVEYOR_HOME: "" }, timeout: 60_000 });
  const locked = cli("mcp", "lock");
  assert.equal(locked.status, 0, locked.stderr);
  const lockFile = JSON.parse(readFileSync(join(plain, "mcp.lock.json"), "utf8"));
  assert.deepEqual(Object.keys(lockFile.servers.tracker.tools), ["close_issue", "triage"]);
  assert.equal(existsSync(join(plain, "factory")), false);
  assert.match(locked.stdout, /^mcp\.lock\.json: 2 tools of 1 servers$/m);
  assert.doesNotMatch(locked.stdout + locked.stderr, /commit/);
  const validated = cli("validate");
  assert.equal(validated.status, 0, validated.stderr);
  assert.match(validated.stdout, /^valid: .* at folder-[0-9a-f]{12}$/m);
});
