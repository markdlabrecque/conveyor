// Intent: the rename of Foundry to Conveyor - "Install convey into ~/.local/bin with the service".
// systemd is played by scripts on PATH; git, npm, the version folders and the command file are real.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { lockPath } from "@conveyor/kernel";
import { commandFile, install, rollback, uninstall, upgrade, versionDirectory, type ServiceFlags } from "../src/service.ts";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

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

/** A home with nothing installed, a source to install from, and what a service of this name needs. */
function machine(t: TestContext) {
  const base = scratch("command");
  const bin = join(base, "bin");
  // A unit's process is this one, so an upgrade sees it start once this process holds the factory's lock.
  const systemctl = `#!/bin/sh\ncase "$*" in\n  *ActiveState*) echo active ;;\n  *MainPID*) echo ${process.pid} ;;\n  *NRestarts*) echo 0 ;;\nesac\n`;
  write(bin, { systemctl, loginctl: "#!/bin/sh\necho yes\n" });
  for (const file of ["systemctl", "loginctl"]) chmodSync(join(bin, file), 0o755);
  setEnv(t, { HOME: join(base, "home"), PATH: `${bin}${delimiter}${process.env.PATH}`, XDG_CONFIG_HOME: join(base, "config"), XDG_DATA_HOME: join(base, "share"), XDG_RUNTIME_DIR: join(base, "run") });

  const source = join(base, "source");
  write(source, {
    "package.json": '{ "name": "product", "version": "1.0.0", "private": true }\n',
    "package-lock.json": '{ "name": "product", "version": "1.0.0", "lockfileVersion": 3, "requires": true, "packages": { "": { "name": "product", "version": "1.0.0" } } }\n',
    // Says which copy answered and with what.
    "packages/cli/src/conveyor.ts": 'console.log(process.argv[1] + " " + process.argv.slice(2).join(" "));\n',
  });
  git(source, "init", "--quiet", "--initial-branch=main");
  const commit = commitAll(source, "chore: a version");
  const flags = (name: string): ServiceFlags => ({ name, data: join(base, "data", name), executor: "local", credentials: join(base, "credentials", name), stopSeconds: 5, start: false, retention: [] });
  const from = { source, force: false, moveExisting: false };
  const program = (data: string, at: string) => join(versionDirectory(data, at), "packages/cli/src/conveyor.ts");
  // Run from another folder, as a person would.
  const call = () => spawnSync(commandFile(), ["status", "two words"], { cwd: base, encoding: "utf8" });
  return { base, source, commit, flags, from, program, call };
}

test("install puts convey on the person's PATH, follows a new version, and uninstall removes it", { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  const flags = m.flags("conveyor");
  const installed = await install(flags, m.from);
  assert.equal(commandFile(), join(m.base, "home", ".local", "bin", "convey"));
  assert.ok(installed.includes(`command: ${commandFile()}`), installed.join("\n"));
  assert.equal(m.call().stdout, `${m.program(flags.data, m.commit)} status two words\n`);

  writeFileSync(join(m.source, "change.txt"), "next\n");
  const next = commitAll(m.source, "chore: the next version");
  await install(flags, m.from);
  assert.equal(m.call().stdout, `${m.program(flags.data, next)} status two words\n`);

  // A second service beside it does not take the command.
  const beside = await install(m.flags("beside"), m.from);
  assert.equal(beside.some((line) => line.startsWith("command:")), false);
  await uninstall("beside", m.flags("beside").credentials, false, m.flags("beside").data);
  assert.equal(m.call().stdout, `${m.program(flags.data, next)} status two words\n`);

  const removed = await uninstall("conveyor", flags.credentials, false, flags.data);
  assert.ok(removed.includes(`removed ${commandFile()}`), removed.join("\n"));
  assert.equal(existsSync(commandFile()), false);
});

test("install run from the installed copy takes the checkout the service was installed from", { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  const flags = m.flags("conveyor");
  await install(flags, m.from);
  await install(flags, { ...m.from, source: versionDirectory(flags.data, m.commit) });
  assert.equal(JSON.parse(readFileSync(join(flags.data, "service.json"), "utf8")).source, m.source);
  assert.equal(m.call().status, 0);

  // A second service, installed through the first one's `convey`.
  const second = m.flags("second");
  await install(second, { ...m.from, source: versionDirectory(flags.data, m.commit) });
  assert.equal(JSON.parse(readFileSync(join(second.data, "service.json"), "utf8")).source, m.source);

  // The data folder named through a link, while the running copy knows itself by its real path.
  const linked = join(m.base, "linked");
  symlinkSync(flags.data, linked);
  await install({ ...flags, data: linked }, { ...m.from, source: versionDirectory(flags.data, m.commit) });
  assert.equal(JSON.parse(readFileSync(join(flags.data, "service.json"), "utf8")).source, m.source);
  assert.equal(m.call().status, 0);
});

test("a convey that cannot be written or removed does not stop an install, upgrade, rollback or uninstall", { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  const flags = m.flags("conveyor");
  await install(flags, m.from);
  const folder = dirname(commandFile());
  chmodSync(folder, 0o555);
  t.after(() => chmodSync(folder, 0o755));

  writeFileSync(join(m.source, "change.txt"), "next\n");
  const next = commitAll(m.source, "chore: the next version");
  const installed = await install(flags, m.from);
  assert.ok(installed.some((line) => line.startsWith(`command: ${commandFile()} could not be written (EACCES`)), installed.join("\n"));
  assert.ok(installed.includes(`running copy: ${versionDirectory(flags.data, next)} (${next.slice(0, 12)})`), installed.join("\n"));

  // An upgrade and a rollback say it too.
  writeFileSync(join(m.source, "change.txt"), "third\n");
  const third = commitAll(m.source, "chore: a third version");
  const factory = join(m.base, "factory");
  mkdirSync(factory);
  const state = join(flags.data, "service.json");
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), factory }));
  mkdirSync(join(m.base, "run", "conveyor"), { recursive: true });
  writeFileSync(lockPath(factory), JSON.stringify({ pid: process.pid, start: null, since: 0, factory, data: flags.data }));
  const said = (lines: string[]) => lines.some((line) => line.startsWith(`command: ${commandFile()} could not be written (EACCES`));
  const up = await upgrade(flags, third, m.source, () => {});
  assert.ok(up.ok && said(up.lines), up.lines.join("\n"));
  const back = await rollback(flags, () => {});
  assert.ok(back.ok && said(back.lines), back.lines.join("\n"));

  const removed = await uninstall("conveyor", flags.credentials, false, flags.data);
  assert.ok(removed.some((line) => line.startsWith(`command: ${commandFile()} could not be removed (EACCES`)), removed.join("\n"));
  assert.equal(removed[0], "removed conveyor.service");
});

test("a convey that no install wrote is left as it is", { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  mkdirSync(join(m.base, "home", ".local", "bin"), { recursive: true });
  writeFileSync(commandFile(), "#!/bin/sh\necho theirs\n", { mode: 0o755 });
  const flags = m.flags("conveyor");
  const installed = await install(flags, m.from);
  assert.ok(installed.includes(`command: ${commandFile()} is not from an install, so it is left as it is`), installed.join("\n"));
  await uninstall("conveyor", flags.credentials, false, flags.data);
  assert.equal(readFileSync(commandFile(), "utf8"), "#!/bin/sh\necho theirs\n");
});

// Intent: CNV-163 - "an upgrade to a version that cannot load the local folder is refused", and the running one is left as it is.
test("an upgrade to a version that cannot load the service's local factory is refused", { timeout: 60_000 }, async (t) => {
  const m = machine(t);
  const flags = m.flags("conveyor");
  await install(flags, m.from);
  const local = join(flags.data, "factory");
  write(local, { "projects/mine.ts": "// a project kept only here\n" });
  const before = readFileSync(join(flags.data, "service.json"), "utf8");
  // A version that keeps its factory in the data folder, and whose validate rejects that folder.
  write(m.source, {
    "packages/cli/src/local-factory.ts": "\n",
    "packages/cli/src/conveyor.ts": `if (process.argv.includes(${JSON.stringify(local)})) { console.error("cannot load it"); process.exit(1); }\n`,
  });
  const next = commitAll(m.source, "chore: a version that rejects the folder");
  await assert.rejects(upgrade(flags, undefined, undefined, () => {}), new RegExp(`${next.slice(0, 12)} do not validate in ${local}:\\ncannot load it`));
  assert.equal(readFileSync(join(flags.data, "service.json"), "utf8"), before);
  assert.equal(existsSync(versionDirectory(flags.data, next)), false);
  assert.equal(readFileSync(join(local, "projects", "mine.ts"), "utf8"), "// a project kept only here\n");
});

// Intent: CNV-163 - "convey project commands without --factory change the service's folder".
test("convey project without --factory changes the installed service's factory", { timeout: 60_000 }, (t) => {
  const m = machine(t);
  const data = join(m.base, "share", "conveyor", "conveyor");
  write(join(m.base, "config", "systemd", "user"), { "conveyor.service": "[Service]\n" });
  write(data, { "service.json": JSON.stringify({ source: m.source, factory: null, current: m.commit, previous: null }) });
  const shipped = fileURLToPath(new URL("../../../factory", import.meta.url));
  for (const part of ["projects", "environments", "agents", "workflows"]) cpSync(join(shipped, part), join(data, "factory", part), { recursive: true });
  const { CONVEYOR_HOME: _, FOUNDRY_HOME: __, NODE_TEST_CONTEXT: ___, ...env } = process.env;
  const cli = fileURLToPath(new URL("../src/conveyor.ts", import.meta.url));
  const done = spawnSync(process.execPath, [cli, "project", "setup", "shop", "--repo", "../shop"], { cwd: m.base, env, encoding: "utf8" });
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stderr, new RegExp(`changing the installed service's factory: ${join(data, "factory")}`));
  assert.ok(existsSync(join(data, "factory", "projects", "shop.ts")));
  assert.ok(existsSync(join(data, "factory", "workflows", "shop", "careful-development.yaml")));
  assert.equal(existsSync(join(m.base, "factory")), false, "nothing is written where the command ran");
});
