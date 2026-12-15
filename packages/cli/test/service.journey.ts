// Intent: piece 6's done-when, against a real systemd user manager - "a killed
// service restarts and finishes its run" and "no token appears in unit, journal,
// logs or process list". It installs a unit under a scratch name, with a temporary
// data folder and a fake credential, and removes both afterwards. It never touches
// the real service. Skipped where there is no user manager or systemd-creds.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SqliteJournal } from "@foundry/kernel";
import { clean, sandbox, write } from "../../kernel/test/support.ts";

const CLI = fileURLToPath(new URL("../src/foundry.ts", import.meta.url));
const FAKE = `FAKE-CREDENTIAL-${Math.random().toString(36).slice(2)}-7f3a9c`;
const systemd = spawnSync("systemctl", ["--user", "is-system-running"], { encoding: "utf8" });
const available = /running|degraded/.test(systemd.stdout) && spawnSync("systemd-creds", ["--version"]).status === 0;

const sh = (command: string, args: string[], input?: string) => spawnSync(command, args, { encoding: "utf8", ...(input !== undefined && { input }) });

test("a killed service restarts and finishes its run, and no token appears anywhere", { skip: !available && "no systemd user manager", timeout: 120_000 }, async (t) => {
  const box = sandbox();
  const name = `foundry-test-${Math.random().toString(36).slice(2, 8)}`;
  const credentials = join(box.base, "credentials");
  const flags = ["--name", name, "--factory", box.factory, "--data", box.data, "--executor", "local", "--credentials", credentials, "--stop-seconds", "3"];
  const foundry = (...args: string[]) => sh(process.execPath, [CLI, ...args, ...flags]);
  const unitFile = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", `${name}.service`);
  t.after(() => {
    foundry("service", "uninstall", "--purge-credentials");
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

  const installed = foundry("service", "install");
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

  // Where a token could be: the unit, the unit's properties, its log, its command line and environment.
  const pid = mainPid();
  const places = {
    unit: readFileSync(unitFile, "utf8"),
    properties: sh("systemctl", ["--user", "show", `${name}.service`]).stdout,
    log: sh("journalctl", ["--user", "--unit", `${name}.service`, "--no-pager"]).stdout,
    cmdline: readFileSync(`/proc/${pid}/cmdline`, "latin1"),
    environ: readFileSync(`/proc/${pid}/environ`, "latin1"),
    processes: execFileSync("ps", ["-eo", "args"], { encoding: "latin1" }),
    status: foundry("service", "status").stdout,
    data: readdirSync(box.data).join("\n"),
  };
  for (const [place, text] of Object.entries(places)) assert.ok(!text.includes(FAKE), `the credential is not in ${place}`);
  assert.match(readFileSync(unitFile, "utf8"), /^LoadCredentialEncrypted=github-token:/m);
  assert.match(places.log, /credentials: github-token\n|credentials: github-token$/m, "the service read its credential file");

  const gone = foundry("service", "uninstall", "--purge-credentials");
  assert.equal(gone.status, 0, gone.stderr);
  assert.equal(existsSync(unitFile), false);
  assert.equal(existsSync(credentials), false);
  assert.match(sh("systemctl", ["--user", "is-active", `${name}.service`]).stdout, /inactive|unknown/);
  writeFileSync(join(box.base, "done"), "");
});
