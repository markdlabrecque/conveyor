// Intent: CNV-168 - "The MCP server and Ask answer from a plain factory": the tools that take a commit take a plain
// folder's saved folder-… ids, stats_get compares two of them with the files that differ, and the Ask tools answer
// through the same server, all with no git repository.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Engine, factoryVersion, LastGood, SqliteJournal } from "@conveyor/kernel";
import { conveyor, serveOverHttp } from "@conveyor/mcp-server";
import { clean, plainVersions, sandbox } from "../../kernel/test/support.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));

test("the MCP server and its Ask tools answer from a plain factory folder", async (t) => {
  const box = sandbox();
  const { plain, first, second } = await plainVersions(box);
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [CLI, "serve", "--stdio", "--factory", plain, "--data", box.data], env: clean() as { [name: string]: string }, stderr: "pipe",
  }));
  t.after(() => client.close());
  const called = async (name: string, args: { [k: string]: unknown } = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: result.isError === true, data: result.structuredContent as any, text: (result.content as { text: string }[])[0]!.text };
  };
  const call = async (name: string, args: { [k: string]: unknown } = {}) => {
    const result = await called(name, args);
    assert.ok(!result.error, `${name}: ${result.text}`);
    return result;
  };

  const current = await factoryVersion(plain);
  assert.equal(current, second);
  const projects = (await call("project_list")).data;
  assert.equal(projects.commit, current);
  assert.ok(projects.projects.some((p: { id: string }) => p.id === "greeter"));

  assert.equal((await call("workflow_list", { commit: first })).data.commit, first);
  assert.equal((await call("definitions_validate", { commit: first.slice(0, 16) })).data.commit, first);
  const unknown = await called("definitions_validate", { commit: "folder-ffff" });
  assert.ok(unknown.error);
  assert.match(unknown.text, /no saved factory version folder-ffff/);

  const compared = (await call("stats_get", { compare: [first, second] })).data;
  assert.deepEqual([compared.a, compared.b, compared.files], [first, second, ["workflows/fix-and-test.ts"]]);

  const settings = (await call("settings")).text;
  assert.match(settings, new RegExp(`Settings of the plain factory folder as it is now, version ${second.slice(0, 19)}\\.`));
  assert.match(settings, /^greeter: workflow /m);
  const metrics = (await call("metrics", { compare: [first, second] })).text;
  assert.match(metrics, new RegExp(`A = ${first.slice(0, 19)}, B = ${second.slice(0, 19)}\\.`));
  assert.match(metrics, /Files that differ between A and B: workflows\/fix-and-test\.ts\./);
});

// Intent: CNV-176 - a service's MCP tools answer from its plain folder's last good version while the folder is broken,
// and definitions_validate still reads the files as they are now.
test("with a broken folder, project_list answers from the last good version and definitions_validate reports the errors", async (t) => {
  const box = sandbox();
  const plain = join(box.base, "plain");
  cpSync(fileURLToPath(new URL("../../kernel/test/fixtures/factory", import.meta.url)), plain, { recursive: true });
  const factory = new LastGood({ root: plain, dataDir: box.data });
  const good = await factory.current();
  writeFileSync(join(plain, "projects/greeter.ts"), "export default {{ broken");
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: box.data });
  const server = await serveOverHttp(conveyor({ engine, root: plain, current: () => factory.current() }), { token: "test-token", port: 0 });
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`), {
    requestInit: { headers: { authorization: "Bearer test-token" } },
  }));
  t.after(async () => {
    await client.close();
    server.close();
    await store.close();
  });
  const call = async (name: string) => (await client.callTool({ name, arguments: {} })).structuredContent as any;

  const projects = await call("project_list");
  assert.equal(projects.commit, good.commit);
  assert.ok(projects.projects.some((p: { id: string }) => p.id === "greeter"));
  assert.match(factory.problem()!.errors.join("\n"), /greeter\.ts/);
  const checked = await call("definitions_validate");
  assert.equal(checked.valid, false);
  assert.notEqual(checked.commit, good.commit);
  assert.match(checked.errors.join("\n"), /greeter\.ts/);
});
