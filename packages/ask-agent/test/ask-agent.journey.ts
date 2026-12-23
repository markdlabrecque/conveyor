// Intent: FOUN-92, the ask-agent part of FOUN-88's approved plan. The captain's
// rule: the agent "should be limited to only the tools needed by Conveyor" and
// only reads. So: exactly the eight read tools, a refusal when Claude Code
// reports another, follow-ups in one session, a container removed with its
// conversation, the plan's limits, a stop, a plain message at a usage limit, and
// a record of time, tools and cost without the text. Real Claude Code in a real
// box behind `askService`; only the model API is played.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { costFile, settings, TOOLS, type Settings } from "@conveyor/ask-agent";
import { DockerExecutor, type Box } from "@conveyor/sandbox";
import { OUT_OF_TURNS } from "../../ask/test/recordings.ts";
import { serving } from "./support.ts";

const STAND_IN = readFileSync(fileURLToPath(new URL("../../agent/test/stand-in-api.mjs", import.meta.url)), "utf8");
const CREDENTIAL = "sk-stand-in-7c3e91";
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

interface Turn { tool?: string; input?: object; text?: string; hang?: boolean; status?: number; message?: string; headers?: { [name: string]: string } }

const executor = new DockerExecutor({ model: { upstream: "http://stand-in:8080", header: "authorization", value: CREDENTIAL } });
after(() => executor.disposeAllSync());

/** Boxes with the played model on their outside network. `alter` changes the command Claude Code is started with. */
function played(turns: Turn[], alter: (args: string[]) => string[] = (args) => args) {
  const made: string[] = [];
  const asked: { authorization: string; body: any }[] = [];
  const env: { [name: string]: string }[] = [];
  const box = async (id: string): Promise<Box> => {
    const real = await executor.box(id);
    const name = `conveyor-stand-in-${id}`;
    docker("run", "--detach", "--name", name, "--network", `conveyor-${id}-external`, "--network-alias", "stand-in",
      "--env", `SCRIPT=${JSON.stringify(turns)}`, "node:24-slim", "node", "--input-type=module", "--eval", STAND_IN);
    docker("exec", name, "node", "-e", `(async()=>{for(;;){try{await fetch("http://127.0.0.1:8080/seen");return}catch{await new Promise(r=>setTimeout(r,50))}}})()`);
    made.push(real.container);
    return {
      ...real,
      spawn: (args, variables = {}) => {
        if (variables.CLAUDE_CONFIG_DIR) env.push(variables);
        return real.spawn(alter(args), variables);
      },
      dispose: async () => {
        try {
          asked.push(...JSON.parse(docker("exec", name, "node", "-e", `fetch("http://127.0.0.1:8080/seen").then(r=>r.text()).then(t=>process.stdout.write(t))`)));
        } finally {
          docker("rm", "--force", name);
          await real.dispose();
        }
      },
    };
  };
  return { sandbox: { box, sweep: () => executor.sweep() }, made, asked, env };
}

const exists = (container: string) => docker("ps", "--all", "--quiet", "--filter", `name=^/${container}$`) !== "";
const tool = (name: string, input: object = {}): Turn => ({ tool: `mcp__conveyor__${name}`, input });
const limits = (more: Partial<Settings> = {}): Settings => ({ ...settings(), ...more });
const costs = (dataDir: string) => readFileSync(costFile(dataDir), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("a question is answered through the eight tools alone, a follow-up stays in the session, and ending removes the container", async () => {
  const model = played([
    tool("run_story", { run: OUT_OF_TURNS }),
    { text: "GH-84 used all its turns. Read: story of run GH-84" },
    { text: "Yes, that run." },
  ]);
  const served = await serving({ sandbox: model.sandbox });
  try {
    const first = await served.send("/api/ask", { question: "Why did GH-84 stop?" });
    assert.equal(first.status, 200);
    assert.deepEqual(first.lines.map((l) => l.type), ["session", "tool", "text", "done"], first.text);
    assert.equal(first.lines[1]!.name, "run_story");
    assert.equal(first.lines[2]!.text, "GH-84 used all its turns. Read: story of run GH-84");
    const session = first.lines[0]!.session;
    const second = await served.send("/api/ask", { question: "That one?", session, run: OUT_OF_TURNS });
    assert.deepEqual(second.lines.map((l) => l.type), ["session", "text", "done"], second.text);
    assert.equal(model.made.length, 1, "one container for the conversation");

    const [a, b] = [first.lines.at(-1)!, second.lines.at(-1)!];
    const recorded = costs(served.dataDir);
    assert.deepEqual(recorded.map((c) => [c.tools, c.costUsd, Object.keys(c).sort()]), [
      [["run_story"], a.costUsd, ["at", "costUsd", "ms", "tools"]],
      [[], b.costUsd, ["at", "costUsd", "ms", "tools"]],
    ]);
    // Two requests of the same size for the first question and one for the second: each is charged its own.
    assert.ok(a.costUsd > 0 && Math.abs(b.costUsd - a.costUsd / 2) < a.costUsd / 4, `${a.costUsd} then ${b.costUsd}`);
    assert.equal(b.spentUsd, a.costUsd + b.costUsd);
    assert.doesNotMatch(readFileSync(costFile(served.dataDir), "utf8"), /GH-84|turns/, "no text of a question or answer is kept");
    assert.equal((await served.store.runs()).length, 5, "nothing was written to the run journal");

    assert.equal((await served.send("/api/ask/end", { session })).body.ended, true);
    assert.equal(exists(model.made[0]!), false);
    assert.equal((await served.send("/api/ask", { question: "Still there?", session })).status, 404);

    const request = model.asked[0]!;
    assert.equal(request.authorization, `Bearer ${CREDENTIAL}`, "the proxy added the credential");
    assert.equal(request.body.model, "claude-sonnet-5-5");
    assert.deepEqual(request.body.tools.map((t: { name: string }) => t.name).sort(), TOOLS.map((n) => `mcp__conveyor__${n}`).sort());
    assert.match(JSON.stringify(request.body.system), /Answer only from what your eight tools return/);
    const history = JSON.stringify(model.asked[2]!.body.messages);
    assert.match(history, /Why did GH-84 stop\?/);
    assert.match(history, new RegExp(`The run open in the person's page: ${OUT_OF_TURNS}`));
    const results = (model.asked[1]!.body.messages as { content: any }[]).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result");
    assert.match(JSON.stringify(results), new RegExp(OUT_OF_TURNS), "the tool's answer reached the model");
    for (const variables of model.env) assert.ok(!Object.values(variables).includes(CREDENTIAL), "the credential does not enter the container");
  } finally {
    await served.close();
  }
});

test("asked about the chat's limit and spending, the agent is given what GET /api/ask returns", async () => {
  for (const dailyUsd of [null, 2]) {
    const model = played([tool("now"), tool("settings"), { text: "Read." }]);
    const served = await serving({ sandbox: model.sandbox, settings: limits({ dailyUsd }) });
    try {
      const at = (hoursAgo: number, costUsd: number) =>
        appendFileSync(costFile(served.dataDir), `${JSON.stringify({ at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), ms: 1000, tools: [], costUsd })}\n`);
      at(25, 5);
      at(2, 0.0616);
      const { spentUsd, limitUsd } = (await served.send("/api/ask", undefined, {}, "GET")).body;
      assert.deepEqual([spentUsd, limitUsd], [0.0616, dailyUsd]);
      const answer = await served.send("/api/ask", { question: "What is the chat's 24-hour spending limit, and how much has it spent?" });
      await served.send("/api/ask/end", { session: answer.lines[0]!.session });
      const results = (model.asked.at(-1)!.body.messages as { content: any }[]).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result");
      assert.equal(results.length, 2, answer.text);
      for (const result of results) {
        const text = JSON.stringify(result);
        assert.ok(text.includes(`last 24 hours: $${spentUsd} before this question, ${limitUsd === null ? "with no 24-hour limit" : `of a 24-hour limit of $${limitUsd}`}`), text);
      }
    } finally {
      await served.close();
    }
  }
});

test("Claude Code reporting a tool beyond the eight is refused, and its container removed", async () => {
  // The real Claude Code, given one built-in tool: what it then reports is what a later version could add by itself.
  const model = played([{ text: "I should never be heard." }], (args) => args.map((arg, i) => (args[i - 1] === "--tools" ? "Read" : arg)));
  const served = await serving({ sandbox: model.sandbox });
  try {
    const answer = await served.send("/api/ask", { question: "What is running?" });
    const last = answer.lines.at(-1)!;
    assert.equal(last.type, "error", answer.text);
    assert.match(last.message, /refused to start the agent: .*only Conveyor's eight read tools.* also reports Read\./);
    assert.doesNotMatch(answer.text, /never be heard/);
    assert.equal(exists(model.made[0]!), false);
  } finally {
    await served.close();
  }
});

test("a question stops at its turn limit, and at a usage limit says when it lifts", async () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const limited: Turn = {
    status: 429, message: "usage limit", headers: {
      "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetsAt),
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
    },
  };
  for (const [turns, config, expected] of [
    [[tool("now")], limits({ turns: 2 }), /limit of 2 turns/],
    [[limited], limits(), /usage limit is reached\. It lifts /],
  ] as const) {
    const model = played([...turns]);
    const served = await serving({ sandbox: model.sandbox, settings: config });
    try {
      const answer = await served.send("/api/ask", { question: "What is running?" });
      const last = answer.lines.at(-1)!;
      assert.match(last.message ?? "", expected, answer.text);
      if (turns[0] === limited) assert.equal(last.resumesAt, resetsAt * 1000);
      assert.equal(costs(served.dataDir).length, 1);
    } finally {
      await served.close();
    }
  }
});

test("one question runs at a time; a stop or its time limit ends it, and the session goes on", async () => {
  const model = played([{ hang: true }, { text: "Here again." }, { hang: true }]);
  const served = await serving({ sandbox: model.sandbox, settings: limits({ minutes: 0.2 }) });
  try {
    let session: string | undefined;
    const first = served.send("/api/ask", { question: "What is running?" });
    // Until the model has been asked, which is when the question is under way.
    while (!model.made.length || !docker("exec", `conveyor-stand-in-${model.made[0]!.slice("conveyor-".length)}`, "node", "-e", `fetch("http://127.0.0.1:8080/seen").then(r=>r.json()).then(s=>process.stdout.write(s.length?"asked":""))`)) await sleep(200);
    session = model.made[0]!.slice("conveyor-ask-".length);
    assert.equal((await served.send("/api/ask", { question: "And me?" })).status, 409);
    const at = Date.now();
    assert.equal((await served.send("/api/ask/stop", { session })).body.stopped, true);
    const stopped = await first;
    assert.equal(stopped.lines.at(-1)!.type, "done", stopped.text);
    assert.equal(stopped.lines.at(-1)!.stopped, true);
    assert.ok(Date.now() - at < 9000, "stopped without waiting for the time limit");

    const second = await served.send("/api/ask", { question: "Still there?", session });
    assert.equal(second.lines.find((l) => l.type === "text")?.text, "Here again.", second.text);
    const third = await served.send("/api/ask", { question: "And now?", session });
    assert.match(third.lines.at(-1)!.message ?? "", /limit of 0\.2 minutes/, third.text);
  } finally {
    await served.close();
  }
});

test("a conversation left idle ends by itself, and a new process sweeps what a killed one left", async () => {
  const model = played([{ text: "Nothing." }]);
  const served = await serving({ sandbox: model.sandbox, settings: limits({ idleMinutes: 0.02 }) });
  try {
    await served.send("/api/ask", { question: "Anything?" });
    for (let i = 0; i < 100 && exists(model.made[0]!); i++) await sleep(200);
    assert.equal(exists(model.made[0]!), false);
  } finally {
    await served.close();
  }
  // A process that opens a box and is killed: its container stays until the next one starts.
  const id = `ask-killed-${process.pid}`;
  const killed = spawnSync(process.execPath, ["--input-type=module", "--eval",
    `import { DockerExecutor } from "@conveyor/sandbox"; await new DockerExecutor().box(${JSON.stringify(id)}); process.kill(process.pid, "SIGKILL");`,
  ], { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8" });
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.equal(exists(`conveyor-${id}`), true);
  const next = await serving({ sandbox: model.sandbox });
  try {
    await next.ask.start();
    assert.equal(exists(`conveyor-${id}`), false);
  } finally {
    await next.close();
  }
});
