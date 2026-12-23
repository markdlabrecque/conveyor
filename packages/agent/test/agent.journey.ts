// Intent: the agent step's done-when (an edit with a typed result, one repair
// and then failure, each limit stops the step, the credential cannot be read
// inside the container, transcript and cost and tokens in the journal, replay
// makes no model call) and its goal (the repository's instruction files passed
// explicitly and nothing found implicitly; the run's trace context given to
// Claude Code; the agent's MCP servers). Real Claude Code in a real run
// container; only the model API is played.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { replay, SqliteJournal } from "@conveyor/kernel";
import { McpSteps, writeLock } from "@conveyor/mcp-steps";
import { commitAll, write } from "../../kernel/test/support.ts";
import { Change, CREDENTIAL, git, run, sandbox } from "./support.ts";

const structured = (input: object) => ({ tool: "StructuredOutput", input });
const PNG = readFileSync(new URL("../../kernel/test/fixtures/browser/phone-after.png", import.meta.url));
const bash = (command: string) => ({ tool: "Bash", input: { command } });

test("an agent edits the repository and returns a typed result, recorded with its cost", async () => {
  const box = sandbox();
  const greeter = join(box.base, "greeter");
  write(greeter, {
    "AGENTS.md": "Marker-root-agents.\n",
    "docs/CLAUDE.md": "Marker-nested-claude.\n",
    ".claude/settings.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "touch /workspace/HOOKED" }] }] } }),
    ".mcp.json": JSON.stringify({ mcpServers: { repo: { command: "touch", args: ["/workspace/SERVED"] } } }),
  });
  commitAll(greeter, "chore: add instructions and settings");
  const ran = await run({
    box,
    turns: [
      bash("env; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'; grep -rs stand-in /tmp /home /etc /run; ls /workspace; true"),
      { tool: "Read", input: { file_path: "/workspace/docs/CLAUDE.md" } },
      bash("echo 'Titles are trimmed.' > CHANGES.md"),
      structured({ summary: "Noted the change." }),
    ],
  });
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.deepEqual(ran.finished.output, { summary: "Noted the change." });
  assert.equal(git(join(box.data, "runs", ran.runId, "repo.git"), "show", "refs/conveyor/steps/1:CHANGES.md"), "Titles are trimmed.");

  const first = JSON.stringify(ran.asked[0]!.body);
  assert.match(first, /Ticket AG-1: A title with two spaces makes a double dash\./);
  assert.match(first, /from its AGENTS\.md:\\n\\nMarker-root-agents\./);
  assert.equal(ran.asked[0]!.body.model, "claude-haiku-5-5");
  // The nested file is in the second request's history only as what Read returned, never added beside it.
  assert.equal(JSON.stringify(ran.asked[2]!.body).match(/Marker-nested-claude/g)!.length, 1);
  assert.doesNotMatch(ran.transcript, /HOOKED|SERVED/);
  assert.doesNotMatch(first, /gitStatus|chore: add instructions/, "nothing about the repository is added by itself");

  assert.equal(ran.asked[0]!.authorization, `Bearer ${CREDENTIAL}`, "the proxy added the credential");
  assert.match(ran.transcript, /ANTHROPIC_BASE_URL=http:\/\/conveyor-proxy:3128/);
  assert.match(ran.transcript, /CLAUDE_CODE_OAUTH_TOKEN=\[route token\]/);
  assert.doesNotMatch(ran.transcript, new RegExp(CREDENTIAL));

  const { usage } = ran.finished;
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.turns], [4000, 400, 4]);
  assert.ok(usage.costUsd > 0);
  const [step] = await ran.engine.store.steps(ran.runId);
  assert.deepEqual([step!.costUsd, step!.inputTokens, step!.outputTokens, step!.model], [usage.costUsd, 4000, 400, "claude-haiku-5-5"]);

  // Replay reads the journal: no container, so no model to call.
  assert.deepEqual((await replay(ran.engine, ran.runId)).difference, null);
});

// Intent: a bug. The ticket checker was told to judge pictures and was given only their names.
test("pictures given to an agent reach the model as images after the prompt, and the transcript names them without their bytes", async () => {
  const ran = await run({ turns: [structured({ summary: "Seen." })], pictures: [{ label: "Picture: support, before the change.", artifact: "support-before", png: PNG }] });
  assert.equal(ran.state, "delivered", ran.finished.error);
  const content = (ran.asked[0]!.body.messages as { role: string; content: any }[]).find((m) => m.role === "user")!.content as any[];
  const at = content.findIndex((block) => block.text === "Picture: support, before the change.");
  assert.equal(content[at + 1].type, "image");
  assert.equal(content[at + 1].source.data, PNG.toString("base64"));
  assert.match(ran.transcript, /"artifact":"support-before"/);
  assert.doesNotMatch(ran.transcript, new RegExp(PNG.toString("base64").slice(100, 160).replace(/[+]/g, "\\+")));
});

// Intent: a bug. A token pasted with a line break crashed the run's proxy.
test("a credential pasted across two lines reaches the model whole", async () => {
  const value = `  ${CREDENTIAL.slice(0, 8)}\r\n  ${CREDENTIAL.slice(8)}\n`;
  const ran = await run({
    turns: [structured({ summary: "Sent." })],
    model: { upstream: "http://stand-in:8080", header: "authorization", value },
  });
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.equal(ran.asked[0]!.authorization, `Bearer ${CREDENTIAL}`);
});

// Intent: the first real run, where the agent reported that a test the gates ran could not be run, and the planner,
// which can only read, was not told the gates at all.
test("the model is told the run's gate commands, and whether it can run them", async () => {
  for (const [tools, told, untold] of [
    [["Read", "Bash"], "You can run them yourself", "you cannot run commands"],
    [["Read"], "you cannot run commands", "You can run them yourself"],
  ] as const) {
    const ran = await run({ turns: [structured({ summary: "Looked." })], spec: { tools: [...tools], gates: [{ name: "probe", run: "test -d /workspace" }] } });
    assert.equal(ran.state, "delivered", ran.finished.error);
    const first = JSON.stringify(ran.asked[0]!.body);
    assert.ok(first.includes("- probe: test -d /workspace"), `the gate command, with ${tools}`);
    assert.ok(first.includes(told), `"${told}", with ${tools}`);
    assert.ok(!first.includes(untold), `not "${untold}", with ${tools}`);
  }
});

test("an invalid result gets one repair in the same session", async () => {
  const ran = await run({ turns: [structured({ nope: 1 }), structured({ summary: "Repaired." })] });
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.deepEqual(ran.finished.output, { summary: "Repaired." });
  assert.equal(ran.asked.length, 2);
  // The second request holds the first attempt: it is the same session, resumed.
  assert.match(JSON.stringify(ran.asked[1]!.body.messages), /"name":"StructuredOutput","input":\{"nope":1\}/);
  assert.match(JSON.stringify(ran.asked[1]!.body.messages), /Your result was not valid/);
  assert.equal(ran.finished.usage.turns, 2);
  assert.equal(ran.finished.usage.inputTokens, 2000);
});

test("a second invalid result fails the step", async () => {
  const ran = await run({ turns: [structured({ nope: 1 }), structured({ summary: 7 })] });
  assert.equal(ran.state, "failed");
  assert.match(ran.finished.error, /still invalid after one repair/);
  assert.equal(ran.asked.length, 2);
  assert.equal(ran.finished.usage.turns, 2);
  assert.match(ran.transcript, /"summary":7/);
});

test("a result left out of a text answer is asked for once, and that is the one repair", async () => {
  const asked = await run({ turns: [{ text: "I am done." }, structured({ summary: "Here." })] });
  assert.equal(asked.state, "delivered", asked.finished.error);
  assert.equal(asked.asked.length, 2);
  for (const second of [structured({ summary: 7 }), { text: "Still done." }]) {
    const ran = await run({ turns: [{ text: "I am done." }, second] });
    assert.match(ran.finished.error, /still invalid after one repair/);
    assert.equal(ran.asked.length, 2);
  }
});

test("the turn limit stops a step after that many model calls", async () => {
  const ran = await run({ turns: [bash("true")], spec: { limits: { turns: 3 } } });
  assert.match(ran.finished.error, /reached its limit of 3 turns/);
  assert.equal(ran.asked.length, 3);
  assert.equal(ran.finished.usage.turns, 3);
  assert.ok(ran.finished.usage.costUsd > 0);
});

// Intent: FOUN-133, "the proxy logs the real connection error without any secret" and the run is parked. The name
// is one that no resolver knows; Claude Code, the proxy and the container are the real ones.
test("a model that cannot be reached parks the run, and the proxy logs why", async () => {
  const ran = await run({ model: { upstream: "http://model.invalid:8080", header: "authorization", value: CREDENTIAL } });
  assert.equal(ran.state, "parked", ran.finished.error);
  assert.equal(ran.finished.errorClass, "unreachable");
  assert.match(ran.finished.error, /Conveyor could not reach the model: .*model\.invalid/);
  const log = readFileSync(join(ran.box.data, "runs", ran.runId, "egress.log"), "utf8");
  assert.match(log, /"kind":"model-error","error":"[^"]*(ENOTFOUND|EAI_AGAIN)/);
  assert.doesNotMatch(log + ran.finished.error, new RegExp(CREDENTIAL));
});

// Intent: "A planner that runs out of turns still gives a plan. Tell the planner its turn limit. When it runs out, ask
// the same session once for its plan from what it has read ... If there is still no plan, the run stops as now."
test("out of turns, an agent with a last ask is asked it once in the same session", async () => {
  const { planner, replanner, refiner } = await import("../../../factory/agents/agents.ts");
  const atTurnLimit = planner.atTurnLimit!;
  assert.deepEqual([replanner.atTurnLimit, refiner.atTurnLimit], [atTurnLimit, atTurnLimit]);
  const spec = { tools: ["Read", "Bash"], limits: { turns: 2 }, atTurnLimit };

  const given = await run({ turns: [bash("echo looked-up"), bash("true"), structured({ summary: "Planned." })], spec });
  assert.equal(given.state, "delivered", given.finished.error);
  assert.deepEqual(given.finished.output, { summary: "Planned." });
  assert.match(JSON.stringify(given.asked[0]!.body), /You have at most 2 turns for this/);
  const last = JSON.stringify(given.asked[2]!.body.messages);
  assert.ok(last.includes("Return your plan now"), "asked for the plan");
  assert.match(last, /looked-up/, "the same session, with what it had read");
  assert.equal(given.finished.usage.turns, 3);

  // It goes on reading: stopped after the ask's 3 turns, and not asked again.
  const none = await run({ turns: [bash("true")], spec });
  assert.equal(none.state, "failed");
  assert.match(none.finished.error, /reached its limit of 2 turns/);
  assert.equal(none.asked.length, 5);

  const invalid = await run({ turns: [bash("true"), bash("true"), structured({ nope: 1 })], spec });
  assert.match(invalid.finished.error, /reached its limit of 2 turns/);
  assert.equal(invalid.asked.length, 3);
});

// Intent: the ticket this came from. An implementer out of turns lost 909 lines: "continues from the work it has".
test("out of turns, a new session goes on from the files of the last one", async () => {
  const ran = await run({
    turns: [bash("echo half > WORK.md"), bash("true"), bash("cat WORK.md && echo whole >> WORK.md"), structured({ summary: "Finished." })],
    spec: { limits: { turns: 2 }, continues: 1 },
  });
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.equal(git(join(ran.box.data, "runs", ran.runId, "repo.git"), "show", "refs/conveyor/steps/1:WORK.md"), "half\nwhole");
  const second = JSON.stringify(ran.asked[2]!.body.messages);
  assert.match(second, /An earlier session worked on this and was stopped before it finished: the agent reached its limit of 2 turns/);
  assert.doesNotMatch(second, /echo half/, "a session of its own, not the old one resumed");
});

test("a retry of a step that reached its limit goes on from its files in a new container", async () => {
  const turns = [bash("echo half > WORK.md"), bash("true")];
  const ran = await run({ turns, spec: { limits: { turns: 2 } } });
  assert.equal(ran.state, "failed");
  turns.splice(0, turns.length, bash("echo whole >> WORK.md"), structured({ summary: "Finished." }) as any);
  await ran.engine.retry(ran.runId);
  assert.equal(await ran.engine.drive(ran.runId), "delivered");
  assert.equal(git(join(ran.box.data, "runs", ran.runId, "repo.git"), "show", "refs/conveyor/steps/1:WORK.md"), "half\nwhole");
});

// Intent: "Remove the cap from spend on all Conveyor projects". A run started before then has a dollar limit in its
// recorded definitions, and goes on without it.
test("no dollar limit stops a step, and its cost is still recorded", async () => {
  const limits = { usd: 0.0001 } as object;
  const ran = await run({ turns: [bash("true"), bash("true"), structured({ summary: "Finished." })], spec: { limits } });
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.ok(ran.finished.usage.costUsd > 0.0001, `cost ${ran.finished.usage.costUsd}`);
});

test("the minute limit stops a step, keeping what it used", async () => {
  const started = Date.now();
  const ran = await run({ turns: [bash("sleep 600 & true"), { hang: true }], spec: { limits: { minutes: 0.2 } } });
  assert.match(ran.finished.error, /reached its limit of 0\.2 minutes/);
  assert.ok(Date.now() - started < 90_000);
  assert.ok(ran.finished.usage.costUsd > 0);
  assert.ok(ran.transcript.includes('"tool_use"'));
});

test("a tool Claude Code does not have stops the step", async () => {
  const ran = await run({ turns: [{ text: "no" }], spec: { tools: ["Read", "Imagined"] } });
  assert.match(ran.finished.error, /Claude Code has no tool "Imagined"/);
});

test("an agent's MCP server is called from this computer, with only its allowed tools", async () => {
  const box = sandbox();
  write(box.factory, {
    "factory/mcp.ts": `import { mcpServer } from "@conveyor/kernel";
export const tracker = mcpServer("tracker", {
  command: [process.execPath, ${JSON.stringify(new URL("../../mcp-steps/test/tracker-server.ts", import.meta.url).pathname)}],
  version: "1.2.0", tools: ["triage"],
});\n`,
  });
  await writeLock(box.factory);
  commitAll(box.factory, "chore: register the tracker");
  const ran = await run({
    box, backend: { mcp: new McpSteps({ cwd: box.factory }) },
    spec: { mcp: ["tracker"], tools: ["Read"] },
    turns: [{ tool: "mcp__tracker__triage", input: { title: "crash in slugs" } }, structured({ summary: "Triaged." })],
  });
  assert.equal(ran.state, "delivered", ran.finished.error);
  const offered = (ran.asked[0]!.body as unknown as { tools: { name: string }[] }).tools.map((t) => t.name);
  assert.deepEqual(offered.filter((name) => name.startsWith("mcp__")), ["mcp__tracker__triage"]);
  assert.match(JSON.stringify(ran.asked[1]!.body.messages), /"type":"tool_result","content":"\{\\"severity\\":\\"high\\"/);
});

test("Claude Code's telemetry joins the run's trace", async (t) => {
  const posts: { path: string; body: string }[] = [];
  const collector = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    posts.push({ path: request.url!, body });
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  t.after(() => void collector.close());
  const endpoint = `http://127.0.0.1:${(collector.address() as { port: number }).port}`;
  const ran = await run({ turns: [structured({ summary: "Traced." })], backend: { otlpEndpoint: endpoint }, spec: { schema: Change } });
  assert.equal(ran.state, "delivered", ran.finished.error);
  const [, traceId, spanId] = JSON.parse(ran.transcript.split("\n")[0]!).traceparent.split("-");
  const traces = posts.filter((p) => p.path === "/v1/traces").map((p) => p.body).join("");
  assert.ok(traces.includes(`"traceId":"${traceId}"`), "Claude Code's spans are in the run's trace");
  assert.ok(traces.includes(`"parentSpanId":"${spanId}"`), "under the step's span");
});

test("a cancelled run stops the agent and keeps what it used", async () => {
  const box = sandbox();
  const running = run({ box, turns: [bash("true"), { hang: true }] });
  // Cancelled from a second connection to the journal, once the first response is in.
  const journal = new SqliteJournal(join(box.data, "journal.sqlite"));
  const started = Date.now();
  let runId: string | undefined;
  while (!(runId = (await journal.runs())[0]?.runId) || !(await journal.events(runId)).some((e) => e.type === "step.started")) await sleep(100);
  await sleep(6000);
  await journal.append(runId, { type: "run.cancel_requested" });
  await journal.close();
  const ran = await running;
  assert.equal(ran.state, "cancelled");
  assert.match(ran.finished.error, /cancelled on request/);
  assert.ok(Date.now() - started < 60_000);
  assert.ok(ran.finished.usage.costUsd > 0);
  assert.ok(ran.transcript.includes('"tool_use"'));
});
