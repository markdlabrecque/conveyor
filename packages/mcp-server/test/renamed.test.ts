// Intent: the first part of renaming Foundry to Conveyor - "an older id for a project", which a workflow folder
// may still carry.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { clean, commitAll, sandbox, write } from "../../kernel/test/support.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));

test("workflow_list names the project of a workflow folder that carries its older id", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const greeter = readFileSync(join(box.factory, "factory/projects/greeter.ts"), "utf8");
  write(box.factory, {
    "factory/workflows/conveyor/careful.ts": 'import { extend } from "@conveyor/kernel";\nimport base from "../fix-and-test.ts";\nexport default extend("careful", base, {});\n',
    "factory/projects/greeter.ts": greeter.replace('project("greeter"', 'project("foundry"').replace(/labels: \{/, 'workflows: ["fix-and-test", "careful", "docs-change"],\n  labels: { careful: "careful", '),
  });
  commitAll(box.factory, "feat: its own workflow");
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "serve", "--factory", box.factory, "--data", box.data, "--stdio"], env: clean() as { [name: string]: string }, stderr: "pipe" }));
  t.after(() => client.close());
  const { workflows } = (await client.callTool({ name: "workflow_list", arguments: {} })).structuredContent as { workflows: { id: string; projects: string[] }[] };
  assert.deepEqual(workflows.find((w) => w.id === "careful")!.projects, ["foundry"]);
});

// Intent: the rename of Foundry to Conveyor - the resource addresses are written under one scheme and read under both.
test("a run's resources are linked under the written scheme and read under either", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "serve", "--factory", box.factory, "--data", box.data, "--executor", "local", "--stdio"], env: clean() as { [name: string]: string }, stderr: "pipe" }));
  t.after(() => client.close());
  const started = await client.callTool({ name: "run_start", arguments: { project: "greeter", ticket: JSON.parse(readFileSync(box.ticket("T-1"), "utf8")) } });
  const { run_id: runId, resources } = started.structuredContent as { run_id: string; resources: { manifest: string } };
  assert.equal(resources.manifest, `conveyor://runs/${runId}/manifest`);
  for (const scheme of ["conveyor", "foundry"]) {
    const read = await client.readResource({ uri: `${scheme}://runs/${runId}/manifest` });
    assert.equal(JSON.parse((read.contents[0] as { text: string }).text).ticket.id, "T-1");
  }
});
