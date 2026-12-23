// Intent: the standard workflow's done-when with real models: the sample ticket
// against the sample repository becomes a branch with passing gates and the
// merge request text, and its replay calls no model. It spends the subscription
// whose token it is given in CLAUDE_CODE_OAUTH_TOKEN. The plan is approved here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ClaudeCode } from "@conveyor/agent";
import { Engine, loadDefinitions, replay, SqliteJournal } from "@conveyor/kernel";
import { DockerExecutor } from "@conveyor/sandbox";
import { LocalForge, TicketDeliverer } from "@conveyor/trackers";
import { box, git, ticket } from "./support.ts";

// Without the line breaks a pasted token may carry, as the executor sends it.
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN?.replace(/\s/g, "");
/** The transcripts and the change request are kept here, ignored by git, to be read after. */
const KEPT = fileURLToPath(new URL("../../../.conveyor/live-workflow/", import.meta.url));
const BRANCH = "conveyor/sa-1-slugs-keep-extra-spaces-as-dashes";

test("real models take the sample ticket to a merge request", { skip: token ? false : "CLAUDE_CODE_OAUTH_TOKEN is not set", timeout: 1_800_000 }, async () => {
  const made = box();
  const engine = new Engine({
    store: new SqliteJournal(join(made.data, "journal.sqlite")),
    dataDir: made.data,
    executor: new DockerExecutor({ model: { upstream: "https://api.anthropic.com", header: "authorization", value: token! } }),
    backends: { agent: new ClaudeCode(), deliver: new TicketDeliverer((p) => new LocalForge(join(made.factory, p.tracker!.path as string))) },
  });
  const loaded = await loadDefinitions(made.factory);
  const runId = await engine.createRun({ loaded, root: made.factory, project: "sample", ticket: ticket("slug-spaces") });
  let state = await engine.drive(runId);
  if (state === "waiting") {
    const [gate] = await engine.store.gates(runId);
    console.log(gate!.question.replaceAll(token!, "[credential]"));
    await engine.answerGate(runId, "approve", "approve");
    state = await engine.drive(runId);
  }
  mkdirSync(KEPT, { recursive: true });
  let spent = 0;
  for (const event of await engine.store.events(runId)) {
    if (event.type !== "step.finished") continue;
    const { usage, error, artifacts, output, kind } = event.payload;
    spent += usage?.costUsd ?? 0;
    console.log(JSON.stringify({ step: event.step, status: event.payload.status, error, usage, ...(kind === "agent" && { output }) }).replaceAll(token!, "[credential]"));
    if (artifacts?.transcript) {
      const transcript = await engine.artifacts.read(runId, artifacts.transcript);
      assert.ok(!transcript.includes(token!), "the credential is not in the transcript");
      writeFileSync(join(KEPT, `${event.step}-${event.payload.visit}.jsonl`), transcript);
    }
  }
  console.log(`state: ${state}  reason: ${(await engine.store.run(runId))!.reason}  list price: $${spent.toFixed(4)}`);
  assert.equal(state, "delivered");
  const text = readFileSync(join(made.forge, "change-requests", `${BRANCH.replace("/", "--")}.md`), "utf8");
  console.log(text);
  console.log(git(made.forge, "diff", "main", BRANCH));
  writeFileSync(join(KEPT, "change-request.md"), text);
  // The delivered branch passes the gates on its own, checked out from the forge.
  const clone = join(made.base, "clone");
  git(made.base, "clone", "--quiet", "--branch", BRANCH, made.forge, clone);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  execFileSync("node", ["--test"], { cwd: clone, env });
  execFileSync("node", ["scripts/check-style.mjs"], { cwd: clone, env });
  assert.deepEqual((await replay(engine, runId)).difference, null);
});
