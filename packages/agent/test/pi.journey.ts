// Intent: FOUN-228's pi-backend part. An agent that says `backend: pi` runs on Pi with the captain's
// pi-claude-subscription extension and the image's pinned Claude Code, behind the run's proxy; the Claude setup token
// never enters the container; errors are read from the response status and headers; a 400 stops the run; Pi's
// leftovers are removed. Real Pi, extension, Claude Code and container; only the model API is played, with a fake token.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commitAll, write } from "../../kernel/test/support.ts";
import { McpSteps, writeLock } from "@conveyor/mcp-steps";
import { CREDENTIAL, git, run, sandbox, type AgentRun, type Turn } from "./support.ts";

const structured = (input: object) => ({ tool: "mcp__pi__StructuredOutput", input });
const bash = (command: string) => ({ tool: "mcp__pi__bash", input: { command } });
const pi = (turns: Turn[], spec: AgentRun = {}, extra: Parameters<typeof run>[0] = {}) =>
  run({ ...extra, turns, spec: { backend: "pi", model: "claude-sonnet-5-5", ...spec } });

test("a Pi agent edits the repository and returns a typed result, recorded with its cost, and the token stays out of the container", async () => {
  const box = sandbox();
  const ran = await pi([
    bash("env; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'; grep -rs stand-in /tmp /home /etc /run; true"),
    bash("echo 'Titles are trimmed.' > CHANGES.md"),
    structured({ summary: "Noted the change." }),
  ], {}, { box });
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.deepEqual(ran.finished.output, { summary: "Noted the change." });
  assert.equal(git(join(box.data, "runs", ran.runId, "repo.git"), "show", "refs/conveyor/steps/1:CHANGES.md"), "Titles are trimmed.");
  assert.equal(ran.asked[0]!.authorization, `Bearer ${CREDENTIAL}`, "the proxy added the credential");
  assert.match(ran.asked[0]!.userAgent ?? "", /client-app\/conveyor\//, "Conveyor names itself");
  assert.match(JSON.stringify(ran.asked[0]!.body), /Ticket AG-1: A title with two spaces/);
  assert.doesNotMatch(JSON.stringify(ran.asked.slice(1).map((a) => a.body.messages)), new RegExp(CREDENTIAL), "the token is not in anything the agent saw");
  assert.doesNotMatch(ran.transcript, new RegExp(CREDENTIAL));
  const { usage } = ran.finished;
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.turns], [3000, 300, 3]);
  assert.ok(usage.costUsd > 0);
  const header = JSON.parse(ran.transcript.split("\n")[0]!);
  assert.deepEqual([header.backend, header.agentVersion, header.provider, header.thinking], ["pi", "1.10.0", "pi-claude-subscription", "medium"]);
});

test("an invalid result gets one repair in the same Pi process, and a second one fails the step", async () => {
  const ran = await pi([structured({ nope: 1 }), structured({ summary: "Repaired." })]);
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.deepEqual(ran.finished.output, { summary: "Repaired." });
  // Pi refuses a result that does not match the schema inside the same turn sequence and stops when the refusal repeats.
  const failed = await pi([structured({ nope: 1 }), structured({ nope: 2 })]);
  assert.equal(failed.state, "failed");
  assert.equal(failed.finished.errorClass, "invalid");
  assert.match(failed.finished.error, /StructuredOutput failed 3 times/);
});

test("a result left out of a text answer is asked for once", async () => {
  const ran = await pi([{ text: "I am done." }, structured({ summary: "Here." })]);
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.equal(ran.asked.length, 2);
  const again = await pi([{ text: "I am done." }, { text: "Still done." }]);
  assert.equal(again.finished.errorClass, "invalid");
});

test("the turn limit stops a Pi step, and an agent with a last ask is asked it once", async () => {
  const ran = await pi([bash("true")], { limits: { turns: 3 } });
  assert.match(ran.finished.error, /reached its limit of 3 turns/);
  assert.equal(ran.finished.usage.turns, 3);
  assert.ok(ran.asked.length <= 4, `at most one request past the limit, saw ${ran.asked.length}`);
  const asked = await pi([bash("true"), bash("true"), structured({ summary: "From what I read." })], { limits: { turns: 2 }, atTurnLimit: "Return your result now." });
  assert.equal(asked.state, "delivered", asked.finished.error);
  assert.match(JSON.stringify(asked.asked.at(-1)!.body.messages), /Return your result now\./);
});

// Intent: "stop the run on any 400 and report it, since its text may be Anthropic's notice about extra usage".
test("a 400 stops the run at once, sends nothing more and reports its text", async () => {
  const ran = await pi([{ status: 400, type: "invalid_request_error", message: "Third-party apps now draw from your extra usage." }, structured({ summary: "Never." })]);
  assert.equal(ran.state, "failed");
  assert.equal(ran.finished.errorClass, "refused");
  assert.match(ran.finished.error, /answered 400/);
  assert.match(ran.finished.error, /extra usage/);
  assert.equal(ran.asked.length, 1);
});

test("errors are read from the status and headers: a plain 429 passes, a rejected plan limit parks with its reset time", async () => {
  const plain = await pi([{ status: 429, type: "rate_limit_error", message: "(not your usage limit)" }]);
  assert.equal(plain.finished.errorClass, "passing");
  const reset = Math.floor(Date.now() / 1000) + 7200;
  const limited = await pi([{ status: 429, type: "rate_limit_error", message: "slow down", headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset) } }]);
  assert.equal(limited.state, "parked", limited.finished.error);
  assert.equal(limited.finished.errorClass, "limit");
  assert.ok(Math.abs(limited.finished.resumeAt - (reset * 1000 + 60_000)) < 1000, `resumes at ${limited.finished.resumeAt}`);
  const overloaded = await pi([{ status: 529, type: "overloaded_error", message: "Overloaded" }]);
  assert.equal(overloaded.finished.errorClass, "passing");
  assert.equal(overloaded.asked.length, 1, "Pi's own retry is off");
});

test("a Claude setup token is refused for Pi's own anthropic provider before any request", async () => {
  const ran = await pi([structured({ summary: "Never." })], {}, { backend: { pi: { provider: "anthropic" } } });
  assert.equal(ran.state, "failed");
  assert.equal(ran.finished.errorClass, "refused");
  assert.match(ran.finished.error, /setup token is allowed through Pi only with the pi-claude-subscription extension/);
  assert.equal(ran.asked.length, 0);
});

test("a Pi agent's MCP server is called from this computer through the extension's relay", async () => {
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
  const ran = await pi(
    [{ tool: "mcp__pi__mcp__tracker__triage", input: { title: "crash in slugs" } }, structured({ summary: "Triaged." })],
    { mcp: ["tracker"], tools: ["Read"] }, { box, backend: { mcp: new McpSteps({ cwd: box.factory }) } },
  );
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.match(JSON.stringify(ran.asked[1]!.body.messages), /severity/);
});

test("Claude Code stays the default: an agent that names no backend never starts Pi", async () => {
  const ran = await run({ turns: [{ tool: "StructuredOutput", input: { summary: "Plain." } }] });
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.equal(JSON.parse(ran.transcript.split("\n")[0]!).backend, undefined);
  assert.doesNotMatch(readFileSync(join(ran.box.data, "runs", ran.runId, "egress.log"), "utf8"), /pi-claude/);
});

// Intent: the pictures a browser step produced reach a Pi agent with its first prompt, which the extension sends through.
test("pictures given to a Pi agent reach the model as images in the prompt", async () => {
  const png = readFileSync(new URL("../../kernel/test/fixtures/browser/phone-after.png", import.meta.url));
  const ran = await pi([structured({ summary: "Seen." })], {}, { pictures: [{ label: "Picture: support, before the change.", artifact: "support-before", png }] });
  assert.equal(ran.state, "delivered", ran.finished.error);
  const content = (ran.asked[0]!.body.messages as { role: string; content: any }[]).find((m) => m.role === "user")!.content as any[];
  assert.ok(content.some((block) => block.type === "image" && block.source.data === png.toString("base64")));
  assert.match(JSON.stringify(content), /Picture: support, before the change\./);
  assert.doesNotMatch(ran.transcript, new RegExp(png.toString("base64").slice(100, 160).replace(/[+]/g, "\\+")));
});

// Intent: FOUN-242. The extension starts Pi's tool server with `node`, which many environment images lack: a Pi step
// there still offers the model its tools, and one whose image's node cannot run the server is refused before any request.
const onImage = (box: ReturnType<typeof sandbox>, files: { [path: string]: string }) => {
  write(box.factory, files);
  commitAll(box.factory, "chore: change the environment's image");
  return box;
};

test("on an image with no node, a Pi step still offers the model its tools", async () => {
  const box = onImage(sandbox(), {
    "factory/environments/node.ts": `import { environment } from "@conveyor/kernel";
export default environment("node-24", { image: "debian:trixie", limits: { cpus: 2, memoryMb: 2048, pids: 512 } });\n`,
  });
  const ran = await pi([bash("command -v node || echo 'no node of its own'"), structured({ summary: "Read it." })], {}, { box });
  assert.equal(ran.state, "delivered", ran.finished.error);
  const offered = ran.asked.map((a) => ((a.body as { tools?: { name: string }[] }).tools ?? []).map((t) => t.name));
  // The extension's tool server offers Pi's tools under its own name, on every request.
  assert.equal(offered.length, 2);
  for (const names of offered) for (const tool of ["bash", "edit", "read", "write", "StructuredOutput"]) assert.ok(names.includes(`mcp__custom-tools__${tool}`), `${tool} in ${names}`);
  // Conveyor's node is on Pi's PATH, after the image's own, which this image does not have.
  assert.match(JSON.stringify(ran.asked[1]!.body.messages), /\/opt\/conveyor-pi\/bin\/node/);
});

test("on an image whose own node cannot run the tool server, a Pi step is refused before any request", async () => {
  const box = onImage(sandbox(), {
    "factory/environments/node.ts": `import { environment } from "@conveyor/kernel";
export default environment("node-24", { dockerfile: "old-node.Dockerfile", limits: { cpus: 2, memoryMb: 2048, pids: 512 } });\n`,
    "factory/environments/old-node.Dockerfile": "FROM node:8-slim AS old\nFROM debian:trixie\nCOPY --from=old /usr/local/bin/node /usr/local/bin/node\n",
  });
  const ran = await pi([structured({ summary: "Never." })], {}, { box });
  assert.equal(ran.state, "failed");
  assert.equal(ran.finished.errorClass, "refused");
  assert.match(ran.finished.error, /Pi's tools need a node in the image that can run .*mcp-schema-server\.cjs/);
  assert.match(ran.finished.error, /SyntaxError/);
  assert.equal(ran.asked.length, 0);
});
