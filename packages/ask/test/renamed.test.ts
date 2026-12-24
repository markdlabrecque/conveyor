// Intent: the first part of renaming Foundry to Conveyor - "an older id for a project and for an environment,
// so stored runs and recorded bench cases still find theirs", in what the read tools answer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { askTools, type Source } from "@conveyor/ask";
import { commitAll, sandbox, write } from "../../kernel/test/support.ts";
import { recording, replayed, SECOND_46, type Recording } from "./recordings.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

async function asking(recordings: Recording[], more: Partial<Source> = {}) {
  const tools = askTools({ ...(await replayed(recordings)), root: ROOT, ...more });
  return (name: string, args: { [key: string]: unknown } = {}) => tools.find((t) => t.name === name)!.answer(args);
}

test("settings shows the container limits of an environment its project names by the older id", async () => {
  const box = sandbox();
  const environment = readFileSync(join(box.factory, "factory/environments/node.ts"), "utf8");
  write(box.factory, {
    "factory/environments/node.ts": environment.replace('"node-24"', '"foundry"'),
    "factory/projects/greeter.ts": readFileSync(join(box.factory, "factory/projects/greeter.ts"), "utf8").replace('"node-24"', '"conveyor"'),
    "factory/projects/handbook.ts": readFileSync(join(box.factory, "factory/projects/handbook.ts"), "utf8").replace('"node-24"', '"conveyor"'),
  });
  commitAll(box.factory, "chore: rename the environment");
  const ask = await asking([], { root: box.factory });
  assert.match(await ask("settings", { project: "greeter" }), /container limits: \{"cpus":2,"memoryMb":2048,"pids":512\}/);
});

test("a ticket whose runs are stored under both ids of its project is one ticket", async () => {
  const under = (project: string, runId: string) => {
    const made = recording(SECOND_46);
    made.runId = runId;
    made.events[0]!.payload.manifest.project = project;
    return made;
  };
  const ask = await asking([under("conveyor", "r-mxow8e7l-000000"), under("foundry", "r-mxow8e7l-000001")]);
  const story = await ask("run_story", { run: "GH-46" });
  assert.match(story, /other runs of GH-46: r-mxow8e7l-00000[01]/);
});
