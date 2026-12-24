// Intent: the first part of renaming Foundry to Conveyor - "the program file each installed version holds, also in
// rollback", old and new environment names, and the folders and service name an install keeps under either name.
// systemd is played by a script on PATH; git, npm, the version folders and the unit file are real.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { lockPath } from "@conveyor/kernel";
import { dataDirectory, defaultName, rollback, upgrade, versionDirectory, type ServiceFlags } from "../src/service.ts";
import { commitAll, git, sandbox, write, clean } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const CLI = fileURLToPath(new URL("../src/conveyor.ts", import.meta.url));

function setEnv(t: TestContext, values: { [name: string]: string }): void {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test("an upgrade and a rollback each start the program file that version holds", { timeout: 60_000 }, async (t) => {
  const base = scratch("versions");
  const bin = join(base, "bin");
  write(bin, {
    // The unit's process is this one, which holds the factory's lock below.
    systemctl: `#!/bin/sh\ncase "$*" in\n  *ActiveState*) echo active ;;\n  *MainPID*) echo ${process.pid} ;;\n  *NRestarts*) echo 0 ;;\n  *show-environment*) echo '{"PATH":"/usr/bin:/bin"}' ;;\nesac\n`,
  });
  chmodSync(join(bin, "systemctl"), 0o755);
  setEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH}`, XDG_CONFIG_HOME: join(base, "config"), XDG_RUNTIME_DIR: join(base, "run") });

  const source = join(base, "source");
  write(source, {
    "package.json": '{ "name": "product", "version": "1.0.0", "private": true }\n',
    "package-lock.json": '{ "name": "product", "version": "1.0.0", "lockfileVersion": 3, "requires": true, "packages": { "": { "name": "product", "version": "1.0.0" } } }\n',
    "packages/cli/src/foundry.ts": "",
  });
  git(source, "init", "--quiet", "--initial-branch=main");
  const old = commitAll(source, "chore: the old name");
  git(source, "mv", "packages/cli/src/foundry.ts", "packages/cli/src/convey.ts");
  const renamed = commitAll(source, "chore: the new name");

  const factory = join(base, "factory");
  mkdirSync(factory);
  const data = join(base, "data");
  write(versionDirectory(data, old), { "packages/cli/src/foundry.ts": "" });
  write(data, { "service.json": JSON.stringify({ source, factory, current: old, previous: null }) });
  mkdirSync(join(base, "run", "conveyor"), { recursive: true });
  writeFileSync(lockPath(factory), JSON.stringify({ pid: process.pid, start: null, since: 0, factory, data }));

  const flags: ServiceFlags = { name: "product", data, executor: "local", credentials: join(base, "credentials"), stopSeconds: 5, start: true, retention: [] };
  const unit = () => readFileSync(join(base, "config", "systemd", "user", "product.service"), "utf8");

  const up = await upgrade(flags, renamed, source, () => {});
  assert.equal(up.ok, true, up.lines.join("\n"));
  assert.ok(unit().includes(`${join(versionDirectory(data, renamed), "packages/cli/src/convey.ts")} serve `), unit());
  const back = await rollback(flags, () => {});
  assert.equal(back.ok, true, back.lines.join("\n"));
  assert.ok(unit().includes(`${join(versionDirectory(data, old), "packages/cli/src/foundry.ts")} serve `), unit());
});

test("an installed service is found under either name's folder and service name", (t) => {
  const base = scratch("installed");
  setEnv(t, { XDG_DATA_HOME: join(base, "share"), XDG_CONFIG_HOME: join(base, "config") });
  assert.equal(defaultName(), "conveyor");
  write(base, { "share/foundry/foundry/service.json": "{}", "config/systemd/user/foundry.service": "" });
  assert.equal(dataDirectory("foundry"), join(base, "share", "foundry", "foundry"));
  assert.equal(defaultName(), "foundry");
  write(base, { "share/conveyor/conveyor/service.json": "{}", "config/systemd/user/conveyor.service": "" });
  assert.equal(defaultName(), "conveyor");
});

test("the old FOUNDRY_ variables are still honoured, and CONVEYOR_ ones outrank them", () => {
  const box = sandbox();
  const home = join(box.base, "moved");
  const listed = spawnSync(process.execPath, [CLI, "gate", "list", "--factory", box.factory], { encoding: "utf8", env: { ...clean(), XDG_DATA_HOME: join(box.base, "share"), FOUNDRY_HOME: home } });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(existsSync(join(home, "journal.sqlite")), true);
  const refused = box.cli(["run", "--project", "greeter", "--ticket", box.ticket("T-1")], { CONVEYOR_EXECUTOR: "", FOUNDRY_EXECUTOR: "neither" });
  assert.match(refused.err, /--executor takes docker or local, not "neither"/);
  const both = box.cli(["run", "--project", "greeter", "--ticket", box.ticket("T-2")], { CONVEYOR_EXECUTOR: "neither", FOUNDRY_EXECUTOR: "local" });
  assert.match(both.err, /--executor takes docker or local, not "neither"/, "set under both names, the new one's value wins");
});

test("a checkout whose data is in .foundry is read there", () => {
  const box = sandbox();
  mkdirSync(join(box.factory, ".foundry"));
  const listed = spawnSync(process.execPath, [CLI, "gate", "list", "--factory", box.factory], { encoding: "utf8", env: { ...clean(), XDG_DATA_HOME: join(box.base, "share") } });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(existsSync(join(box.factory, ".foundry", "journal.sqlite")), true);
  assert.equal(existsSync(join(box.factory, ".conveyor")), false);
});

test("a server given its token as FOUNDRY_MCP_TOKEN accepts it", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const token = "foundry-test-token-0123456789";
  const child = spawn(process.execPath, [CLI, "serve", "--port", "0", "--stop-seconds", "2", "--factory", box.factory, "--data", box.data],
    { env: { ...clean(), XDG_RUNTIME_DIR: join(box.base, "run"), FOUNDRY_MCP_TOKEN: token } });
  t.after(() => void child.kill("SIGKILL"));
  let out = "";
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => {
      out += d;
      const found = /mcp: (\S+)/.exec(out);
      if (found) resolve(found[1]!);
    });
    child.on("exit", () => reject(new Error(out)));
  });
  const ask = (bearer: string) => fetch(url, {
    method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal((await ask("not-it")).status, 401);
  assert.notEqual((await ask(token)).status, 401);
  assert.equal(existsSync(join(box.data, "mcp-token")), false);
});
