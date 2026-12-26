// Intent: CNV-32. One set of session rules for Claude Code and Pi: the same limits, last ask, single repair and error
// classes on both, tested without Docker. Each backend's process here is played: the lines it writes are written by
// hand in the shape the adapters read, and are not output of a real Claude Code or Pi.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { StepError, UNREACHABLE, type Json } from "@conveyor/kernel";
import { ClaudeCode } from "../src/claude.ts";
import { PiAgent } from "../src/pi.ts";
import { failureClass, runSession, SessionRecord, type Backend, type Reply } from "../src/session.ts";

const schema = { type: "object", required: ["summary"], properties: { summary: { type: "string" } }, additionalProperties: false };
const TOKEN = ["route", "value", "for", "redaction"].join("-"); // made-up placeholder, not a credential

// ---- The rules, with a played backend ----

function played(replies: Reply[], turnsEach = 1, reminded = false) {
  const record = new SessionRecord({ ANTHROPIC_BASE_URL: "http://proxy", CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
  const asks: { message: string; lastAsk: boolean; turnsLeft: number }[] = [];
  const backend: Backend = {
    record,
    reminded: () => reminded,
    async ask(message, ask) {
      asks.push({ message, lastAsk: ask.lastAsk, turnsLeft: ask.turnsLeft });
      record.turns += turnsEach;
      record.transcript.push(`asked with ${TOKEN}`);
      return replies.shift() ?? { kind: "ended", reason: "no more replies" };
    },
  };
  return { backend, asks };
}

const options = (extra: object = {}) => ({
  prompt: "Do it", limits: { turns: 5, minutes: 10 }, schema, signal: new AbortController().signal, margin: 60_000, deadline: Date.now() + 600_000, ...extra,
});

async function failure(promise: Promise<unknown>): Promise<StepError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof StepError, String(error));
    return error;
  }
  assert.fail("the session did not fail");
}

test("a valid output is returned after one ask", async () => {
  const { backend, asks } = played([{ kind: "output", value: { summary: "done" } }]);
  assert.deepEqual(await runSession(backend, options()), { summary: "done" });
  assert.deepEqual(asks, [{ message: "Do it", lastAsk: false, turnsLeft: 5 }]);
});

test("an invalid result gets exactly one repair, then fails invalid", async () => {
  const { backend, asks } = played([{ kind: "output", value: { summary: 1 } }, { kind: "invalid", problem: "still wrong" }]);
  const error = await failure(runSession(backend, options()));
  assert.equal(error.errorClass, "invalid");
  assert.match(error.message, /still invalid after one repair: still wrong/);
  assert.equal(asks.length, 2);
  assert.match(asks[1]!.message, /^Your result was not valid: .*\nReturn a result that matches the required schema, by calling StructuredOutput\.$/);
  assert.equal(asks[1]!.turnsLeft, 4);
});

test("no repair is made once the turns are spent, or after the backend's own reminder", async () => {
  const spent = played([{ kind: "invalid", problem: "no result" }], 5);
  const error = await failure(runSession(spent.backend, options()));
  assert.equal(error.errorClass, "invalid");
  assert.match(error.message, /reached its limit of 5 turns before a repair/);
  assert.equal(spent.asks.length, 1);
  const reminded = played([{ kind: "invalid", problem: "no result" }], 1, true);
  assert.match((await failure(runSession(reminded.backend, options()))).message, /still invalid after one repair/);
  assert.equal(reminded.asks.length, 1);
});

test("out of turns with atTurnLimit makes one last ask; a second turns or an invalid result fails at the turn limit", async () => {
  for (const second of [{ kind: "turns" }, { kind: "invalid", problem: "x" }] as Reply[]) {
    const { backend, asks } = played([{ kind: "turns" }, second]);
    const error = await failure(runSession(backend, options({ atTurnLimit: "Give your result now." })));
    assert.equal(error.errorClass, "limit");
    assert.equal(error.limit, "turns");
    assert.match(error.message, /reached its limit of 5 turns/);
    assert.deepEqual(asks[1], { message: "Give your result now.", lastAsk: true, turnsLeft: 3 });
    assert.equal(asks.length, 2);
  }
  const last = played([{ kind: "turns" }, { kind: "output", value: { summary: "from what I read" } }]);
  assert.deepEqual(await runSession(last.backend, options({ atTurnLimit: "Now." })), { summary: "from what I read" });
});

test("out of turns without atTurnLimit fails at once; out of minutes is a limit; refused is refused", async () => {
  const turns = played([{ kind: "turns" }]);
  const error = await failure(runSession(turns.backend, options()));
  assert.deepEqual([error.errorClass, error.limit, turns.asks.length], ["limit", "turns", 1]);
  const minutes = await failure(runSession(played([{ kind: "timeout" }]).backend, options()));
  assert.deepEqual([minutes.errorClass, minutes.limit, minutes.message], ["limit", undefined, "the agent reached its limit of 10 minutes"]);
  const refused = await failure(runSession(played([{ kind: "refused", reason: "another model" }]).backend, options()));
  assert.deepEqual([refused.errorClass, refused.message], ["refused", "another model"]);
});

test("an aborted step fails with the signal's reason; every error carries the usage and the redacted transcript", async () => {
  const controller = new AbortController();
  controller.abort(new Error("timed out after 10m"));
  const { backend } = played([{ kind: "output", value: { summary: "late" } }]);
  const error = await failure(runSession(backend, options({ signal: controller.signal })));
  assert.equal(error.message, "timed out after 10m");
  assert.deepEqual(error.usage, { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 });
  assert.equal(error.transcript, "asked with [route token]\n");
});

test("one classifier of the model service's failures for both backends", () => {
  const now = 1_000;
  const cases: [Parameters<typeof failureClass>[0], string, number?][] = [
    [{ reason: `the model's service answered 502: ${UNREACHABLE}: ENOTFOUND`, status: 502 }, "unreachable"],
    [{ reason: `Claude Code failed: API Error: ${UNREACHABLE}: ECONNREFUSED` }, "unreachable"],
    [{ reason: "429", status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": "1800000000" } }, "limit", 1_800_000_000_000 + 60_000],
    [{ reason: "429", status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" } }, "limit", now + 3_600_000],
    [{ reason: "Claude Code failed: limit", usageLimit: true, resetsAt: 1_900_000_000 }, "limit", 1_900_000_000_000 + 60_000],
    [{ reason: "bad request", status: 400 }, "refused"],
    [{ reason: "no", status: 401 }, "engine"],
    [{ reason: "no", status: 403 }, "engine"],
    [{ reason: "busy", status: 429, headers: { "anthropic-ratelimit-unified-status": "allowed_warning" } }, "passing"],
    [{ reason: "x", status: 500 }, "passing"],
    [{ reason: "x", status: 529 }, "passing"],
    [{ reason: "something odd" }, "engine"],
  ];
  for (const [given, errorClass, resumeAt] of cases) {
    const found = failureClass(given, now, 60_000);
    assert.equal(found.errorClass, errorClass, given.reason);
    assert.equal(found.resumeAt, resumeAt, given.reason);
  }
  assert.match(failureClass({ reason: "the model's service answered 400", status: 400 }, now, 0).reason, /The run is stopped: this may be Anthropic's notice about extra usage/);
});

// ---- The two adapters, on a played container ----

type Script = (message: { [key: string]: any }, out: (line: object) => void, err: (text: string) => void, end: (code: number) => void) => void;

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  closed = false;
  end(code: number) {
    if (this.closed) return;
    this.closed = true;
    setImmediate(() => {
      this.stdout.end();
      this.stderr.end();
      this.emit("close", code);
    });
  }
  kill() {
    this.end(137);
    return true;
  }
}

/** A container whose agent program is played by `script`, one stdin message at a time. */
function workspace(script: Script) {
  const hostRepo = mkdtempSync(join(tmpdir(), "conveyor-session-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", hostRepo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "--quiet");
  git("commit", "--quiet", "--allow-empty", "-m", "start");
  git("update-ref", "refs/conveyor/base", "HEAD");
  let main: FakeChild | undefined;
  return {
    dir: "/w", repository: hostRepo, hostRepo, container: "c",
    run: async () => ({ exitCode: 0, output: "" }),
    openModelRoute: async () => ({ env: { ANTHROPIC_BASE_URL: "http://conveyor-proxy:3128", CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, telemetry: async () => [], close: async () => {} }),
    spawn(args: string[]) {
      const child = new FakeChild();
      if (args.some((arg) => arg.startsWith("kill "))) {
        main?.end(143);
        child.end(0);
      } else if (args.includes("/usr/local/bin/claude") || args.includes("/usr/local/bin/pi")) {
        main = child;
        let rest = "";
        child.stdin.on("data", (chunk) => {
          const lines = (rest + chunk).split("\n");
          rest = lines.pop()!;
          for (const line of lines) {
            setImmediate(() => script(JSON.parse(line), (m) => child.stdout.write(`${JSON.stringify(m)}\n`), (t) => child.stderr.write(t), (code) => child.end(code)));
          }
        });
        child.stdin.on("finish", () => child.end(0));
      } else {
        child.stdin.on("finish", () => child.end(0));
        child.stdin.resume();
      }
      return child;
    },
  };
}

function request(ws: object, model = "claude-sonnet-5-5") {
  return {
    runId: "r1", signal: new AbortController().signal, traceparent: "00-0-0-01", workspace: ws,
    agent: { type: "agent", name: "implementer", model, prompt: { file: "p.md", text: "Do it" }, tools: ["Read"], mcp: [], limits: { turns: 8, minutes: 3 } },
    input: {}, schema, servers: [], lock: null, gates: [], services: [],
  } as any;
}

const piPrompt = (script: (out: (line: object) => void, err: (text: string) => void) => void): Script => (message, out, err) => {
  if (message.type === "prompt") {
    script(out, err);
    out({ type: "agent_settled" });
  }
};

test("Pi parks the run when the proxy cannot reach the model, as Claude Code does", async () => {
  const ws = workspace(piPrompt((out, err) => {
    err(`CONVEYOR_RESPONSE ${JSON.stringify({ status: 502, headers: {} })}\n`);
    out({ type: "message_end", message: { role: "assistant", model: "claude-sonnet-5-5", stopReason: "error", errorMessage: `${UNREACHABLE}: ENOTFOUND` } });
  }));
  const error = await failure(new PiAgent().run(request(ws)));
  assert.equal(error.errorClass, "unreachable");
  assert.match(error.message, /answered 502: Conveyor could not reach the model: ENOTFOUND/);
});

test("Pi refuses an answer from a model other than the one asked for", async () => {
  const ws = workspace(piPrompt((out) => {
    out({ type: "message_end", message: { role: "assistant", model: "claude-opus-5-5", stopReason: "toolUse", usage: { input: 3, output: 2 } } });
    out({ type: "turn_end" });
  }));
  const error = await failure(new PiAgent().run(request(ws)));
  assert.equal(error.errorClass, "refused");
  assert.match(error.message, /"claude-opus-5-5".*"claude-sonnet-5-5"/);
});

test("Pi returns a valid result through StructuredOutput", async () => {
  const ws = workspace(piPrompt((out) => {
    out({ type: "message_end", message: { role: "assistant", model: "claude-sonnet-5-5", stopReason: "toolUse", usage: { input: 3, output: 2 } } });
    out({ type: "tool_execution_end", toolName: "StructuredOutput", result: { details: { summary: "done" } } });
    out({ type: "turn_end" });
  }));
  const result = await new PiAgent().run(request(ws));
  assert.deepEqual(result.output, { summary: "done" });
  assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 2, costUsd: 0, turns: 1 });
});

const claude = (result: (out: (line: object) => void) => void, model = "claude-sonnet-5-5"): Script => (message, out) => {
  if (message.type !== "user") return;
  out({ type: "system", subtype: "init", session_id: "s1", model, tools: ["Read", "StructuredOutput"], mcp_servers: [] });
  result(out);
};

test("Claude Code refuses another model, and an unreachable model parks the run, as on Pi", async () => {
  const other = await failure(new ClaudeCode().run(request(workspace(claude(() => {}, "claude-opus-5-5")))));
  assert.equal(other.errorClass, "refused");
  assert.match(other.message, /"claude-opus-5-5".*"claude-sonnet-5-5"/);
  const down = await failure(new ClaudeCode().run(request(workspace(claude((out) => {
    out({ type: "result", subtype: "success", is_error: true, api_error_status: 502, result: `API Error: 502 ${UNREACHABLE}: ENOTFOUND` });
  })))));
  assert.equal(down.errorClass, "unreachable");
});

test("Claude Code returns a valid result, and repairs an invalid one once", async () => {
  let asked = 0;
  const ws = workspace(claude((out) => {
    asked++;
    out({ type: "assistant", message: { id: `m${asked}`, model: "claude-sonnet-5-5", content: [{ type: "tool_use" }], usage: { input_tokens: 4, output_tokens: 1 } }, parent_tool_use_id: null });
    out({ type: "result", subtype: "success", structured_output: asked === 1 ? { summary: 3 } : ({ summary: "fixed" } as Json) });
  }));
  const result = await new ClaudeCode().run(request(ws));
  assert.deepEqual(result.output, { summary: "fixed" });
  assert.equal(asked, 2);
  assert.equal(result.usage.turns, 2);
});
