// Intent: piece 6 of Conveyor's second plan - the unit restarts on failure, starts
// at boot where lingering is on, needs no administrator rights, and holds no token:
// it names credential files and nothing else.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CREDENTIALS, presentCredentials, unitText, word } from "../src/service.ts";

const options = {
  name: "conveyor-test", node: "/usr/bin/node", cli: "/opt/conveyor/packages/cli/src/conveyor.ts", factory: "/srv/my factory", data: "/srv/data",
  executor: "docker" as const, stopSeconds: 60, path: "/usr/bin:/bin", credentials: { "github-token": "/home/sam/.config/conveyor/credentials/github-token.cred" },
};

test("the unit restarts on failure, starts with the user's manager, and loads encrypted credentials by file", () => {
  const text = unitText(options);
  assert.match(text, /^Restart=on-failure$/m);
  assert.match(text, /^WantedBy=default\.target$/m);
  assert.match(text, /^LoadCredentialEncrypted=github-token:\/home\/sam\/\.config\/conveyor\/credentials\/github-token\.cred$/m);
  assert.match(text, /^TimeoutStopSec=90$/m, "systemd waits for the stop limit plus the teardown before it kills");
  assert.doesNotMatch(text, /^(User|Group)=|^AmbientCapabilities/m, "a user unit needs no administrator rights");
  const environment = text.split("\n").filter((line) => line.startsWith("Environment="));
  assert.deepEqual(environment, ["Environment=PATH=/usr/bin:/bin"], "no credential is set in the unit's environment");
});

test("a path with a space, a dollar or a percent is quoted for systemd", () => {
  assert.equal(word("/srv/my factory"), '"/srv/my factory"');
  assert.equal(word("/srv/a$b%c"), '"/srv/a$$b%%c"');
  assert.equal(word("/srv/plain-path_1"), "/srv/plain-path_1");
  assert.throws(() => word("a\nExecStartPre=rm -rf /"), /line break/);
  assert.match(unitText(options), /--factory "\/srv\/my factory"/);
});

// Intent: FOUN-294 - on NixOS, which has no /usr/bin/rm, the unit could not remove a leftover credentials folder.
test("the unit runs no program but the Node it was given", () => {
  const programs = unitText(options).split("\n").flatMap((line) => /^Exec\w+=-?(\S+)/.exec(line)?.[1] ?? []);
  assert.deepEqual(programs, ["/usr/bin/node", "/usr/bin/node"], "one starts the service, one cleans up after it");
});

test("only the named credentials are read", () => {
  assert.deepEqual(Object.keys(CREDENTIALS), ["github-token", "github-app-id", "github-app-key", "gitlab-token", "mcp-token", "claude-oauth-token", "anthropic-api-key"]);
  assert.deepEqual(presentCredentials("/nonexistent-folder"), {});
});

// Intent: piece 4 of Conveyor's third plan - the data folder is outside any checkout,
// install refuses one inside a git worktree, and moves an existing .conveyor when asked.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parseAllowHost, repoPath } from "@conveyor/kernel";
import { dataDirectory, install, moveExisting, refreshUnit, rollback, validationTarget, versionDirectory, worktreeAround } from "../src/service.ts";
import { write } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

test("the data folder is under XDG_DATA_HOME, or ~/.local/share", (t) => {
  const before = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.XDG_DATA_HOME = "/srv/share";
  assert.equal(dataDirectory("conveyor"), "/srv/share/conveyor/conveyor");
  delete process.env.XDG_DATA_HOME;
  // A home of its own: an install under either product name on this computer would change the folder.
  process.env.HOME = "/home/sam";
  assert.equal(dataDirectory("scratch"), "/home/sam/.local/share/conveyor/scratch");
});

test("a project path under ./.conveyor/mirrors/ lives in the data folder, any other is the factory's", () => {
  assert.equal(repoPath("/src/conveyor", "/home/sam/.local/share/conveyor/conveyor", "./.conveyor/mirrors/seymour.git"), "/home/sam/.local/share/conveyor/conveyor/mirrors/seymour.git");
  assert.equal(repoPath("/src/conveyor", "/data", ".conveyor/example/sample-app"), "/src/conveyor/.conveyor/example/sample-app", "only the mirrors move");
  assert.equal(repoPath("/src/conveyor", "/data", "../repos/app"), "/src/repos/app");
  assert.equal(repoPath("/src/conveyor", "/src/conveyor/.conveyor", "./.conveyor/mirrors/a.git"), "/src/conveyor/.conveyor/mirrors/a.git");
});

test("install refuses a data folder inside a git worktree before it changes anything", async () => {
  const checkout = scratch("wt");
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: checkout });
    const data = join(checkout, ".conveyor");
    assert.equal(await worktreeAround(data), checkout);
    const flags = { name: "conveyor-test-never", data, executor: "local" as const, credentials: join(checkout, "c"), stopSeconds: 3, start: false, retention: [] };
    await assert.rejects(install(flags, { source: checkout, force: false, moveExisting: false }), /inside the git worktree .*lost with it/);
    assert.equal(existsSync(join(data, "versions")), false);
    assert.equal(await worktreeAround(join(tmpdir(), "conveyor-wt-none", "x")), null);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("an existing .conveyor moves to the data folder, and never over a journal", () => {
  const base = scratch("move");
  try {
    mkdirSync(join(base, "old", ".conveyor"), { recursive: true });
    writeFileSync(join(base, "old", ".conveyor", "journal.sqlite"), "journal");
    const data = join(base, "share", "conveyor");
    moveExisting(join(base, "old", ".conveyor"), data);
    assert.equal(readFileSync(join(data, "journal.sqlite"), "utf8"), "journal");
    assert.equal(existsSync(join(base, "old", ".conveyor")), false);
    mkdirSync(join(base, "again"));
    assert.throws(() => moveExisting(join(base, "again"), data), /already holds a journal/);
    assert.throws(() => moveExisting(join(base, "none"), join(base, "fresh")), /no .* to move/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// Intent: a bug - an upgrade run from a short-lived shell wrote that shell's temporary command
// folders into the running service's unit. Install, upgrade and rollback write the unit the same way.
// Intent: the web page's extra host name outlives the command that set it, and a unit without one is as before.
test("the extra host name goes into the unit's environment, from the state every command keeps", async () => {
  assert.equal(unitText({ ...options, allowHost: null }), unitText(options));
  const base = scratch("host");
  const before = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = join(base, "config");
    const state = { source: base, factory: null, current: "e96a6d6884d3", previous: null };
    const flags = { name: "conveyor-test-host", data: base, executor: "local" as const, credentials: join(base, "c"), stopSeconds: 3, start: false, retention: [] };
    const unit = async (more: object) => {
      writeFileSync(join(base, "service.json"), JSON.stringify({ ...state, ...more }));
      await refreshUnit(flags);
      return readFileSync(join(base, "config", "systemd", "user", "conveyor-test-host.service"), "utf8");
    };
    const named = await unit({ allowHost: "machine.example.ts.net" });
    assert.match(named, /^Environment=CONVEYOR_ALLOW_HOST=machine\.example\.ts\.net$/m);
    assert.doesNotMatch(named, /allow-host/, "a version from before the setting would refuse an argument it does not know");
    assert.doesNotMatch(await unit({}), /ALLOW_HOST/);
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
    rmSync(base, { recursive: true, force: true });
  }
});

test("the extra host name is one full name, or none", () => {
  assert.equal(parseAllowHost(undefined), undefined);
  assert.equal(parseAllowHost("none"), null);
  assert.equal(parseAllowHost(""), null);
  assert.equal(parseAllowHost("Machine.Example.ts.net"), "machine.example.ts.net");
  for (const bad of ["https://a.example", "a.example:4680", "a.example/x", "*.example", "a.example,b.example", "a.example b.example", "127.0.0.1", "machine"]) {
    assert.throws(() => parseAllowHost(bad), /one full host name/, bad);
  }
});

test("the unit's PATH is not the calling shell's, and a unit that is there keeps its own", async () => {
  const base = scratch("path");
  const before = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  try {
    const data = join(base, "data");
    mkdirSync(data);
    writeFileSync(join(data, "service.json"), JSON.stringify({ source: base, factory: null, current: "e96a6d6884d3", previous: null }));
    process.env.XDG_CONFIG_HOME = join(base, "config");
    const session = join(base, "session-bin");
    process.env.PATH = [session, before.PATH].join(delimiter);
    // The user manager is stood in: what a real one holds is the computer's own, and NixOS's has no /usr/bin.
    mkdirSync(session);
    writeFileSync(join(session, "systemctl"), `#!/bin/sh\necho '{"PATH":"/run/wrappers/bin:/run/current-system/sw/bin"}'\n`, { mode: 0o755 });
    const flags = { name: "conveyor-test-path", data, executor: "local" as const, credentials: join(base, "c"), stopSeconds: 3, start: false, retention: [] };
    const file = join(base, "config", "systemd", "user", "conveyor-test-path.service");
    const line = () => readFileSync(file, "utf8").split("\n").filter((l) => l.includes("PATH="));

    await refreshUnit(flags);
    const [written] = line();
    assert.equal(written, `Environment=PATH=${dirname(process.execPath)}:/run/wrappers/bin:/run/current-system/sw/bin`);

    const edited = 'Environment="PATH=%h/my tools:/usr/bin"';
    writeFileSync(file, readFileSync(file, "utf8").replace(written!, () => edited).replace("RestartSec=5", "RestartSec=6"));
    await refreshUnit(flags);
    assert.deepEqual(line(), [edited]);
    assert.match(readFileSync(file, "utf8"), /^RestartSec=5$/m, "the rest of the unit is written again");
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});

// Intent: CNV-163 - rolling back to a version that reads plain folders but rejects the local one is refused, and nothing changes.
test("a rollback to a version that cannot load the local factory is refused, and the state is left as it was", async () => {
  const data = join(scratch("rollback"), "data");
  const [current, previous] = ["c".repeat(40), "d".repeat(40)];
  const local = join(data, "factory");
  write(versionDirectory(data, previous), {
    "packages/kernel/src/load.ts": "export function isPlainFactory() {}\n",
    "packages/cli/src/conveyor.ts": `if (process.argv.includes(${JSON.stringify(local)})) { console.error("cannot load it"); process.exit(1); }\n`,
  });
  write(local, { "projects/mine.ts": "// kept\n" });
  const state = JSON.stringify({ source: data, factory: null, current, previous });
  writeFileSync(join(data, "service.json"), state);
  const flags = { name: "conveyor-test-rollback", data, executor: "local" as const, credentials: join(data, "c"), stopSeconds: 3, start: false, retention: [] };
  try {
    await assert.rejects(rollback(flags, () => {}), /cannot load .*factory, so the service is not rolled back to it:\ncannot load it/);
    assert.equal(readFileSync(join(data, "service.json"), "utf8"), state);
    assert.equal(readFileSync(join(local, "projects", "mine.ts"), "utf8"), "// kept\n");
  } finally {
    rmSync(dirname(data), { recursive: true, force: true });
  }
});

// Intent: CNV-163 - an upgrade validates what the new version will read: the local folder once it is there, before
// that the running factory it would be filled from.
test("an upgrade validates the new copy against the local folder, or before it exists against the running copy", () => {
  const data = join(scratch("target"), "data");
  const [copy, running, outside, local] = [versionDirectory(data, "e".repeat(40)), versionDirectory(data, "f".repeat(40)), join(data, "..", "mine"), join(data, "factory")];
  try {
    write(running, { "factory/projects/a.ts": "\n" });
    write(copy, { "factory/projects/b.ts": "\n" });
    assert.equal(validationTarget(data, copy, null, running), copy, "a version that does not use the local folder reads its own");
    write(copy, { "packages/cli/src/local-factory.ts": "\n" });
    assert.equal(validationTarget(data, copy, null, running), running);
    assert.equal(validationTarget(data, copy, null, null), copy, "a fresh install fills from the copy itself");
    write(local, { "projects/a.ts": "\n", ".unconfirmed": "" });
    assert.equal(validationTarget(data, copy, null, running), running, "a fill never confirmed is filled again");
    rmSync(join(local, ".unconfirmed"));
    assert.equal(validationTarget(data, copy, null, running), local);
    assert.equal(validationTarget(data, copy, outside, running), outside, "a named factory is the one read");
  } finally {
    rmSync(dirname(data), { recursive: true, force: true });
  }
});
