// Intent: piece 6's done-when, against a real systemd user manager - "a killed
// service restarts and finishes its run" and "no token appears in unit, journal,
// logs or process list". It installs a unit under a scratch name, with a temporary
// data folder and a fake credential, and removes both afterwards. It never touches
// the real service, and takes free ports, so it passes while a real one holds the
// default port (a bug: it timed out there). Skipped where there is no user manager or systemd-creds.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SqliteJournal } from "@conveyor/kernel";
import { clean, sandbox, write } from "../../kernel/test/support.ts";
import { scratchSource } from "./scratch-source.ts";

const CLI = fileURLToPath(new URL("../src/conveyor.ts", import.meta.url));
const FAKE = `FAKE-CREDENTIAL-${Math.random().toString(36).slice(2)}-7f3a9c`;
const systemd = spawnSync("systemctl", ["--user", "is-system-running"], { encoding: "utf8" });
const available = /running|degraded/.test(systemd.stdout) && spawnSync("systemd-creds", ["--version"]).status === 0;

const sh = (command: string, args: string[], input?: string) => spawnSync(command, args, { encoding: "utf8", ...(input !== undefined && { input }) });

test("a killed service restarts and finishes its run, and no token appears anywhere", { skip: !available && "no systemd user manager", timeout: 240_000 }, async (t) => {
  const box = sandbox();
  const name = `conveyor-test-${Math.random().toString(36).slice(2, 8)}`;
  const credentials = join(box.base, "credentials");
  const source = scratchSource();
  const flags = ["--name", name, "--factory", box.factory, "--data", box.data, "--executor", "local", "--credentials", credentials, "--stop-seconds", "3", "--port", "0", "--source", source.dir];
  const conveyor = (...args: string[]) => sh(process.execPath, [CLI, ...args, ...flags]);
  const unitFile = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", `${name}.service`);
  t.after(() => {
    conveyor("service", "uninstall", "--purge-credentials");
  });

  // A fake credential, from stdin, encrypted: the file holds no plaintext.
  const stored = sh(process.execPath, [CLI, "service", "credential", "github-token", ...flags], FAKE);
  assert.equal(stored.status, 0, stored.stderr);
  assert.ok(!readFileSync(join(credentials, "github-token.cred"), "latin1").includes(FAKE));

  // An unfinished run, killed mid-step, for the service to pick up.
  write(box.data, { hold: "" });
  box.scripts("echo $$ > ../../../pid.part && mv ../../../pid.part ../../../pid\nif [ -e ../../../hold ]; then sleep 50; fi\necho 'Titles are trimmed.' >> CHANGES.md");
  const first = spawn(process.execPath, [CLI, "run", "--project", "greeter", "--ticket", box.ticket("GR-40"), "--factory", box.factory, "--data", box.data], { env: clean(), stdio: "ignore" });
  for (let i = 0; i < 200 && !existsSync(join(box.data, "pid")); i++) await new Promise((r) => setTimeout(r, 50));
  first.kill("SIGKILL");
  await new Promise((r) => first.on("exit", r));
  rmSync(join(box.data, "pid"));

  const installed = conveyor("service", "install");
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  const mainPid = () => Number(sh("systemctl", ["--user", "show", `${name}.service`, "--property=MainPID", "--value"]).stdout.trim());
  const waitFor = async (what: () => boolean, why: string, ms = 40_000) => {
    const end = Date.now() + ms;
    while (!what()) {
      assert.ok(Date.now() < end, `timed out: ${why}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  await waitFor(() => existsSync(join(box.data, "pid")) && mainPid() > 0, "the service resumes the run");
  const killed = mainPid();
  process.kill(killed, "SIGKILL");
  await waitFor(() => {
    const now = mainPid();
    return now > 0 && now !== killed;
  }, "systemd restarts it");
  const restarts = sh("systemctl", ["--user", "show", `${name}.service`, "--property=NRestarts", "--value"]).stdout.trim();
  assert.equal(restarts, "1", sh("systemctl", ["--user", "show", `${name}.service`]).stdout.split("\n").filter((l) => /^(MainPID|Result|NRestarts|ActiveState|SubState|ExecMain)/.test(l)).join(" | ") + ` killed=${killed}`);

  rmSync(join(box.data, "hold"));
  const state = async () => {
    const store = new SqliteJournal(join(box.data, "journal.sqlite"));
    try {
      const [run] = await store.runs();
      return run?.state;
    } finally {
      await store.close();
    }
  };
  let ended: string | undefined;
  await waitFor(() => {
    void state().then((s) => (ended = s));
    return ended === "delivered";
  }, "the restarted service finishes the run", 60_000);
  assert.ok(readdirSync(join(box.data, "versions")).length === 1, "the service runs its own copy, kept in the data folder");

  // Where a token could be: the unit, the unit's properties, its log, its command line and environment.
  const pid = mainPid();
  const places = {
    unit: readFileSync(unitFile, "utf8"),
    properties: sh("systemctl", ["--user", "show", `${name}.service`]).stdout,
    log: sh("journalctl", ["--user", "--unit", `${name}.service`, "--no-pager"]).stdout,
    cmdline: readFileSync(`/proc/${pid}/cmdline`, "latin1"),
    environ: readFileSync(`/proc/${pid}/environ`, "latin1"),
    processes: execFileSync("ps", ["-eo", "args"], { encoding: "latin1" }),
    status: conveyor("service", "status").stdout,
    data: readdirSync(box.data).join("\n"),
  };
  for (const [place, text] of Object.entries(places)) assert.ok(!text.includes(FAKE), `the credential is not in ${place}`);
  assert.match(readFileSync(unitFile, "utf8"), /^LoadCredentialEncrypted=github-token:/m);
  assert.match(places.log, /credentials: github-token\n|credentials: github-token$/m, "the service read its credential file");

  const gone = conveyor("service", "uninstall", "--purge-credentials");
  assert.equal(gone.status, 0, gone.stderr);
  assert.equal(existsSync(unitFile), false);
  assert.equal(existsSync(credentials), false);
  assert.match(sh("systemctl", ["--user", "is-active", `${name}.service`]).stdout, /inactive|unknown/);
  writeFileSync(join(box.base, "done"), "");
});

// Intent: piece 4 of Conveyor's third plan, "done when": under a scratch name with a fake
// credential, removing the source checkout leaves the service and its journal working, an
// upgrade keeps a waiting run, a broken version goes back by itself, and replay still works.
test("a service outlives its source, upgrades with a waiting run, goes back from a broken version, and replays", { skip: !available && "no systemd user manager", timeout: 400_000 }, async (t) => {
  const box = sandbox();
  const source = scratchSource();
  const name = `conveyor-test-${Math.random().toString(36).slice(2, 8)}`;
  const credentials = join(box.base, "credentials");
  const home = box.data;
  const flags = ["--name", name, "--factory", box.factory, "--data", home, "--executor", "local", "--credentials", credentials, "--stop-seconds", "3", "--port", "0"];
  const conveyor = (...args: string[]) => sh(process.execPath, [CLI, ...args, ...flags]);
  t.after(() => {
    conveyor("service", "uninstall", "--purge-credentials");
    rmSync(source.dir, { recursive: true, force: true });
  });
  const waitFor = async (what: () => boolean, why: string, ms = 40_000) => {
    const end = Date.now() + ms;
    while (!what()) {
      assert.ok(Date.now() < end, `timed out: ${why}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const running = () => /^commit: (\w+)$/m.exec(conveyor("status").stdout)?.[1];
  const short = (commit: string) => commit.slice(0, 12);
  const first = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source.dir, encoding: "utf8" }).trim();

  assert.equal(sh(process.execPath, [CLI, "service", "credential", "github-token", ...flags, "--source", source.dir], FAKE).status, 0);

  // A run that waits for a person, in the journal the service will use.
  box.scripts("printf '\\n[Travel](travel.md)\\n' >> index.md");
  const made = spawnSync(process.execPath, [CLI, "run", "--project", "handbook", "--ticket", box.ticket("HB-9"), "--factory", box.factory, "--data", home], { encoding: "utf8", env: clean() });
  const waiting = /^(r-\S+)\s+\S+\s+\S+\s+waiting/m.exec(made.stdout)?.[1];
  assert.ok(waiting, made.stdout + made.stderr);

  const installed = conveyor("service", "install", "--source", source.dir, "--allow-host", "machine.example.ts.net", "--concurrency", "3");
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  await waitFor(() => running() === short(first), "the service runs the first commit");
  // What the running process was given, after each command that did not name it again.
  const host = () => {
    const pid = sh("systemctl", ["--user", "show", `${name}.service`, "--property=MainPID", "--value"]).stdout.trim();
    return /(?:^|\0)CONVEYOR_ALLOW_HOST=([^\0]*)/.exec(readFileSync(`/proc/${pid}/environ`, "latin1"))?.[1];
  };
  assert.equal(host(), "machine.example.ts.net");
  // Intent: FOUN-124, part revisions-first - runs at once is kept by every upgrade and shown by convey status.
  const atOnce = () => {
    const pid = sh("systemctl", ["--user", "show", `${name}.service`, "--property=MainPID", "--value"]).stdout.trim();
    return /\0--concurrency\0(\d+)\0/.exec(readFileSync(`/proc/${pid}/cmdline`, "latin1"))?.[1];
  };
  assert.equal(atOnce(), "3");
  assert.match(conveyor("status").stdout, /^runs at once: 3$/m);
  assert.match(conveyor("status").stdout, /source: no newer commit/);

  // Upgrade to a newer commit: the waiting run is still waiting, and the journal was backed up.
  source.change("README.md", (text) => `${text}\nA second version.\n`, "docs: second");
  assert.match(conveyor("status").stdout, /source: 1 newer commit/);
  const second = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source.dir, encoding: "utf8" }).trim();
  const upgraded = conveyor("service", "upgrade", "--source", source.dir);
  assert.equal(upgraded.status, 0, upgraded.stderr + upgraded.stdout);
  await waitFor(() => running() === short(second), "the service runs the second commit");
  assert.equal(host(), "machine.example.ts.net", "an upgrade keeps the extra host name");
  assert.equal(atOnce(), "3", "an upgrade keeps the runs at once");
  assert.match(conveyor("gate", "list").stdout, new RegExp(waiting));
  assert.ok(readdirSync(join(home, "backups")).some((f) => f.startsWith("journal-before-switch")), "the journal was copied before the switch");

  // A version that validates but does not start: the service goes back by itself.
  const broken = source.change("packages/cli/src/conveyor.ts", (text) => text.replace("async function serveCommand(): Promise<void> {", 'async function serveCommand(): Promise<void> {\n  throw new Error("broken on purpose");'), "fix: break serve");
  const refused = conveyor("service", "upgrade", "--source", source.dir);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, new RegExp(`${short(broken)} did not start`));
  assert.match(refused.stdout, new RegExp(`went back to ${short(second)}`));
  await waitFor(() => running() === short(second), "the service is back on the second commit");
  assert.equal(host(), "machine.example.ts.net", "going back keeps it");
  assert.equal(atOnce(), "3", "going back keeps the runs at once");
  assert.match(conveyor("gate", "list").stdout, new RegExp(waiting));

  // Rollback by hand, and again; only two versions are kept.
  assert.equal(conveyor("service", "rollback").status, 0);
  await waitFor(() => running() === short(first), "rollback runs the first commit");
  assert.equal(host(), "machine.example.ts.net", "a rollback keeps it");
  assert.equal(atOnce(), "3", "a rollback keeps the runs at once");
  assert.equal(conveyor("service", "rollback").status, 0);
  await waitFor(() => running() === short(second), "a second rollback runs the second commit");
  const removed = conveyor("service", "upgrade", "--to", second, "--source", source.dir, "--allow-host", "none");
  assert.equal(removed.status, 0, removed.stderr + removed.stdout);
  assert.equal(host(), undefined, "with no newer commit the setting alone changes");
  assert.equal(running(), short(second));
  assert.equal(atOnce(), "3", "taking the host name away leaves the runs at once");
  const fewer = conveyor("service", "upgrade", "--to", second, "--source", source.dir, "--concurrency", "1");
  assert.equal(fewer.status, 0, fewer.stderr + fewer.stdout);
  assert.equal(atOnce(), "1", "with no newer commit the number alone changes");
  assert.ok(readdirSync(join(home, "versions")).length <= 2, "the last two versions are kept");

  // Removing the source leaves the service working; the waiting run is answered and replays.
  rmSync(source.dir, { recursive: true, force: true });
  assert.match(conveyor("status").stdout, /source: .* is gone/);
  const pid = sh("systemctl", ["--user", "show", `${name}.service`, "--property=MainPID", "--value"]).stdout.trim();
  process.kill(Number(pid), "SIGKILL");
  await waitFor(() => { const now = sh("systemctl", ["--user", "show", `${name}.service`, "--property=MainPID", "--value"]).stdout.trim(); return now !== pid && Number(now) > 0; }, "systemd restarts it with its source gone");
  assert.ok(existsSync(join(home, "journal.sqlite")));
  assert.equal(conveyor("service", "uninstall").status, 0);
  const answered = conveyor("gate", "answer", waiting, "protect", "--choice", "approve");
  assert.match(answered.stdout, /docs-change {2}delivered/, answered.stderr);
  const replayed = conveyor("replay", waiting);
  assert.match(replayed.stdout, /the same/, replayed.stdout + replayed.stderr);
});

test("a service installed from a task's worktree upgrades after that worktree is removed", { skip: !available && "no systemd user manager", timeout: 400_000 }, async (t) => {
  const box = sandbox();
  const source = scratchSource();
  const name = `conveyor-test-${Math.random().toString(36).slice(2, 8)}`;
  const tree = `${source.dir}-task`;
  const flags = ["--name", name, "--factory", box.factory, "--data", box.data, "--executor", "local", "--credentials", join(box.base, "credentials"), "--stop-seconds", "3", "--port", "0"];
  const conveyor = (...args: string[]) => sh(process.execPath, [CLI, ...args, ...flags]);
  t.after(() => {
    conveyor("service", "uninstall", "--purge-credentials");
    rmSync(source.dir, { recursive: true, force: true });
    rmSync(tree, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
  git(source.dir, "worktree", "add", "--quiet", "-b", "inf/task", tree);
  writeFileSync(join(tree, "README.md"), `${readFileSync(join(tree, "README.md"), "utf8")}\nFrom a task.\n`);
  git(tree, "commit", "--quiet", "-am", "docs: from a task");
  const built = git(tree, "rev-parse", "HEAD");

  const installed = conveyor("service", "install", "--source", tree);
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  assert.match(readFileSync(join(box.data, "service.json"), "utf8"), new RegExp(`"source": "${source.dir.replaceAll("/", "\\/")}"`), "the main checkout is recorded, not the worktree");
  assert.match(readFileSync(join(box.data, "service.json"), "utf8"), new RegExp(built), "the worktree's commit is the one built");

  git(source.dir, "worktree", "remove", "--force", tree);
  assert.ok(!existsSync(tree));
  writeFileSync(join(source.dir, "README.md"), `${readFileSync(join(source.dir, "README.md"), "utf8")}\nOn main.\n`);
  git(source.dir, "commit", "--quiet", "-am", "docs: on main");
  assert.match(conveyor("status").stdout, /source: 1 newer commit/);
  const upgraded = conveyor("service", "upgrade");
  assert.equal(upgraded.status, 0, upgraded.stderr + upgraded.stdout);
  const main = git(source.dir, "rev-parse", "main");
  assert.ok(!/is gone/.test(upgraded.stderr + upgraded.stdout), upgraded.stderr + upgraded.stdout);
  assert.match(upgraded.stderr + upgraded.stdout, new RegExp(`copying ${main.slice(0, 12)} from ${source.dir}`), upgraded.stderr + upgraded.stdout);
});

// Intent: FOUN-294 - a service stopped in its first second, while systemd still decrypts its credentials, leaves
// their folder behind, and every later start fails with "File exists" unless the unit removes it.
test("a service stopped while its credentials are being read starts again", { skip: !available && "no systemd user manager", timeout: 120_000 }, async (t) => {
  const box = sandbox();
  const source = scratchSource();
  const name = `conveyor-test-${Math.random().toString(36).slice(2, 8)}`;
  const flags = ["--name", name, "--factory", box.factory, "--data", box.data, "--executor", "local", "--credentials", join(box.base, "credentials"), "--stop-seconds", "3", "--port", "0"];
  const conveyor = (...args: string[]) => sh(process.execPath, [CLI, ...args, ...flags]);
  t.after(() => {
    conveyor("service", "uninstall", "--purge-credentials");
    rmSync(source.dir, { recursive: true, force: true });
  });
  const systemctl = (verb: string) => {
    const done = sh("systemctl", ["--user", verb, `${name}.service`]);
    assert.equal(done.status, 0, done.stderr);
  };
  const serves = async (after: string) => {
    const end = Date.now() + 20_000;
    while (!/^commit: \w+$/m.test(conveyor("status").stdout)) {
      assert.ok(Date.now() < end, `the service does not serve after ${after}: ${sh("journalctl", ["--user", "--unit", `${name}.service`, "--no-pager", "--output", "cat"]).stdout}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  assert.equal(sh(process.execPath, [CLI, "service", "credential", "github-token", ...flags], FAKE).status, 0);
  const installed = conveyor("service", "install", "--source", source.dir);
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  await serves("install");

  const folder = join(process.env.XDG_RUNTIME_DIR!, "systemd", "temporary-credentials", `${name}.service`);
  systemctl("restart");
  for (const end = Date.now() + 5_000; !existsSync(folder); await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() < end, "systemd starts to read the credentials");
  systemctl("stop");
  assert.equal(existsSync(folder), false, "the stopped service's credentials folder is gone");
  systemctl("start");
  await serves("a stop in its first second");
  assert.equal(sh("systemctl", ["--user", "show", `${name}.service`, "--property=NRestarts", "--value"]).stdout.trim(), "0", "it started the first time");
});

// Intent: CNV-163 - upgrading Conveyor can no longer drop a project. With no --factory the service keeps its factory in
// <data>/factory: a project the new version lacks stays, a second upgrade leaves local edits alone, and a version that
// cannot load the folder is refused.
test("the service's local factory keeps a project through upgrades, keeps edits, and refuses a version that rejects it", { skip: !available && "no systemd user manager", timeout: 400_000 }, async (t) => {
  const box = sandbox();
  const source = scratchSource();
  const name = `conveyor-test-${Math.random().toString(36).slice(2, 8)}`;
  const flags = ["--name", name, "--data", box.data, "--executor", "local", "--credentials", join(box.base, "credentials"), "--stop-seconds", "3", "--port", "0"];
  const conveyor = (...args: string[]) => sh(process.execPath, [CLI, ...args, ...flags]);
  t.after(() => {
    conveyor("service", "uninstall", "--purge-credentials");
    rmSync(source.dir, { recursive: true, force: true });
  });
  const extra = join(box.data, "factory", "projects", "extra.ts");
  const head = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: source.dir, encoding: "utf8" }).trim().slice(0, 12);
  const serves = async (commit: string) => {
    const end = Date.now() + 40_000;
    while (/^commit: (\w+)$/m.exec(conveyor("status").stdout)?.[1] !== commit) {
      assert.ok(Date.now() < end, `the service does not serve ${commit}: ${sh("journalctl", ["--user", "--unit", `${name}.service`, "--no-pager", "--output", "cat"]).stdout}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  writeFileSync(join(source.dir, "factory", "projects", "extra.ts"), readFileSync(join(source.dir, "factory", "projects", "sample.ts"), "utf8").replace('project("sample", {', 'project("extra", {\n  ticketPrefix: "EXT",'));
  execFileSync("git", ["-C", source.dir, "add", "--all"]);
  execFileSync("git", ["-C", source.dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "chore: an extra project"]);
  const first = head();
  const installed = conveyor("service", "install", "--source", source.dir);
  assert.equal(installed.status, 0, installed.stderr + installed.stdout);
  await serves(first);
  assert.ok(existsSync(extra), "the first start fills the folder");
  assert.match(conveyor("status").stdout, new RegExp(`^factory: ${join(box.data, "factory")}$`, "m"));

  rmSync(join(source.dir, "factory", "projects", "extra.ts"));
  const second = source.change("README.md", (text) => `${text}\nWithout the extra project.\n`, "chore: drop the extra project");
  assert.equal(conveyor("service", "upgrade", "--source", source.dir).status, 0);
  await serves(second.slice(0, 12));
  assert.ok(existsSync(extra), "the project the new version lacks is still there");

  writeFileSync(extra, `${readFileSync(extra, "utf8")}// edited here\n`);
  const third = source.change("README.md", (text) => `${text}\nA third version.\n`, "docs: third");
  assert.equal(conveyor("service", "upgrade", "--source", source.dir).status, 0);
  await serves(third.slice(0, 12));
  assert.match(readFileSync(extra, "utf8"), /\/\/ edited here\n$/, "a second upgrade leaves local edits as they are");

  source.change("packages/cli/src/conveyor.ts", (text) => text.replace('case "validate": {', 'case "validate": {\n      if (isPlainFactory(root)) throw new Error("rejects plain folders on purpose");'), "fix: reject plain folders");
  const refused = conveyor("service", "upgrade", "--source", source.dir);
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr + refused.stdout, /do not validate in .*rejects plain folders on purpose/s);
  await serves(third.slice(0, 12));
  assert.match(readFileSync(extra, "utf8"), /\/\/ edited here\n$/);
});
