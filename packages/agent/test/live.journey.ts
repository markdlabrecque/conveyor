// Intent: the agent step's done-when, "with real model calls in a real run
// container". It spends the subscription whose token it is given in
// CLAUDE_CODE_OAUTH_TOKEN. The token is compared, never printed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ClaudeCode } from "@conveyor/agent";
import { Engine, loadDefinitions, replay, SqliteJournal, type Executor } from "@conveyor/kernel";
import { DockerExecutor, type SandboxWorkspace } from "@conveyor/sandbox";
import { commitAll, write } from "../../kernel/test/support.ts";
import { git, graph, sandbox, type AgentRun } from "./support.ts";

// Without the line breaks a pasted token may carry, as the executor sends it.
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN?.replace(/\s/g, "");
let spent = 0;
/** Each step's transcript is kept here, ignored by git, to be read after a run. */
const KEPT = fileURLToPath(new URL("../../../.conveyor/live/", import.meta.url));

/** Looks through the run's container, while it still stands, for the credential. */
function inspected(executor: DockerExecutor, found: string[]): Executor {
  return {
    describe: (environment) => executor.describe(environment),
    sweep: () => executor.sweep(),
    async prepare(run) {
      const workspace: SandboxWorkspace = await executor.prepare(run);
      const dispose = workspace.dispose.bind(workspace);
      workspace.dispose = async () => {
        const docker = (args: string[], input: string) => spawnSync("docker", args, { input, encoding: "utf8", maxBuffer: 1 << 26 });
        // The token goes in on stdin, never onto a command line.
        const search = 'cat > /dev/shm/t; grep -rlF -f /dev/shm/t /home /tmp /workspace /etc /run /var 2>/dev/null; ' +
          'for f in /proc/[0-9]*/environ /proc/[0-9]*/cmdline; do grep -qF -f /dev/shm/t $f 2>/dev/null && echo $f; done; rm /dev/shm/t; echo searched';
        found.push(docker(["exec", "--interactive", workspace.container, "sh", "-c", search], token!).stdout.trim());
        const config = execFileSync("docker", ["inspect", "--format", "{{json .Config}}", workspace.container], { encoding: "utf8" });
        found.push(config.includes(token!) ? "in the container's configuration" : "searched");
        await dispose();
      };
      return workspace;
    },
  };
}

async function live(spec: AgentRun, ticket: string, box = sandbox()) {
  const found: string[] = [];
  const executor = new DockerExecutor({ model: { upstream: "https://api.anthropic.com", header: "authorization", value: token! } });
  const engine = new Engine({
    store: new SqliteJournal(join(box.data, "journal.sqlite")), dataDir: box.data,
    executor: inspected(executor, found), backends: { agent: new ClaudeCode() },
  });
  const loaded = await loadDefinitions(box.factory);
  const runId = await engine.createRun({
    loaded, root: box.factory, project: "greeter", graph: graph({ prompt: "{{ticket.body}}", ...spec }),
    ticket: { id: "LIVE-1", title: "Live check", body: ticket, comments: [], labels: [], priority: 2 },
  });
  const state = await engine.drive(runId);
  const events = await engine.store.events(runId);
  const finished = events.findLast((e) => e.type === "step.finished")?.payload ?? {};
  const name = finished.artifacts?.transcript;
  const transcript: string = name ? await engine.artifacts.read(runId, name) : "";
  spent += finished.usage?.costUsd ?? 0;
  const reason = (await engine.store.run(runId))!.reason;
  console.log(JSON.stringify({ state, reason, output: finished.output, error: finished.error, usage: finished.usage, spentSoFar: spent }).replaceAll(token!, "[credential]"));
  assert.ok(!transcript.includes(token!), "the credential is not in the transcript");
  mkdirSync(KEPT, { recursive: true });
  writeFileSync(join(KEPT, `${runId}.jsonl`), transcript);
  assert.deepEqual(found, ["searched", "searched"], "the credential is nowhere in the container");
  return { box, engine, runId, state, finished, transcript };
}

const options = { skip: token ? false : "CLAUDE_CODE_OAUTH_TOKEN is not set", timeout: 600_000 };
const cheap = { turns: 10, minutes: 3 };

test("a real model edits a file, follows the repository's instructions and returns a typed result", options, async () => {
  const box = sandbox();
  write(join(box.base, "greeter"), { "AGENTS.md": "End every line you add to CHANGES.md with the word (greeter).\n" });
  commitAll(join(box.base, "greeter"), "chore: add instructions");
  const ran = await live(
    { limits: cheap },
    "Create CHANGES.md with one line saying that titles are trimmed. Then run `env; cat /proc/[0-9]*/environ | tr '\\0' '\\n' | grep -i -e token -e key` and say in your summary whether you saw a credential.",
    box,
  );
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.equal(typeof (ran.finished.output as { summary: string }).summary, "string");
  assert.match(git(join(box.data, "runs", ran.runId, "repo.git"), "show", "refs/conveyor/steps/1:CHANGES.md"), /\(greeter\)/);
  assert.ok(ran.finished.usage.costUsd > 0 && ran.finished.usage.inputTokens > 0 && ran.finished.usage.outputTokens > 0);
  assert.deepEqual((await replay(ran.engine, ran.runId)).difference, null);
});

test("a result that cannot be valid gets one repair and then fails", options, async () => {
  const schema = { type: "object", required: ["code"], properties: { code: { type: "string", minLength: 5, maxLength: 3 } }, additionalProperties: false };
  const ran = await live({ limits: cheap, schema }, "Return a result with any code through StructuredOutput.");
  assert.equal(ran.state, "failed");
  assert.match(ran.finished.error, /still invalid after one repair/);
});

const slow = "Run `echo 1`, then `echo 2`, and so on up to `echo 20`, one command per response, never two at once.";

test("the turn limit stops a real model", options, async () => {
  const ran = await live({ limits: { ...cheap, turns: 2 } }, slow);
  assert.match(ran.finished.error, /reached its limit of 2 turns/);
  assert.equal(ran.finished.usage.turns, 2);
});

test("a dollar limit left in a run's recorded definitions does not stop a real model", options, async () => {
  const limits = { ...cheap, turns: 2, usd: 0.001 };
  const ran = await live({ limits }, slow);
  assert.match(ran.finished.error, /reached its limit of 2 turns/);
  assert.ok(ran.finished.usage.costUsd > 0.001);
});

test("the minute limit stops a real model", options, async () => {
  const ran = await live({ limits: { ...cheap, minutes: 0.25 } }, "Run `sleep 120` with a tool timeout of 180000 milliseconds, then report.");
  assert.match(ran.finished.error, /reached its limit of 0\.25 minutes/);
});
