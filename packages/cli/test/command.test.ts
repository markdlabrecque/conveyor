// Intent: the rename of Foundry to Conveyor - "Install convey into ~/.local/bin with the service".
// systemd is played by scripts on PATH; git, npm, the version folders and the command file are real.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { commandFile, install, uninstall, versionDirectory, type ServiceFlags } from "../src/service.ts";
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
  write(bin, { systemctl: "#!/bin/sh\nexit 0\n", loginctl: "#!/bin/sh\necho yes\n" });
  for (const file of ["systemctl", "loginctl"]) chmodSync(join(bin, file), 0o755);
  setEnv(t, { HOME: join(base, "home"), PATH: `${bin}${delimiter}${process.env.PATH}`, XDG_CONFIG_HOME: join(base, "config"), XDG_DATA_HOME: join(base, "share") });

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

test("a convey that cannot be written or removed does not stop an install or an uninstall", { timeout: 60_000 }, async (t) => {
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
