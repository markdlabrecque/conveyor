// Intent: the kernel's done-when "a run killed mid-step resumes from its last
// finished step", and the plan's "a step that was running is reset to its start
// ref and run again".
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SqliteJournal } from "@foundry/kernel";
import { clean, git, runsIn, sandbox, write } from "./support.ts";

const CLI = fileURLToPath(new URL("../../cli/src/foundry.ts", import.meta.url));

const appears = (dir: string, name: string) => new Promise<void>((resolve) => {
  const watcher = watch(dir, () => check());
  const check = () => {
    if (!existsSync(join(dir, name))) return;
    watcher.close();
    resolve();
  };
  check();
});

const running = (pid: number) => {
  try {
    // A killed process stays listed as a zombie until its new parent collects it.
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

test("a run killed mid-step resumes from its last finished step", { timeout: 60_000 }, async () => {
  const box = sandbox();
  write(box.data, { hold: "" });
  box.scripts([
    "echo implement >> ../../../executed",
    "if [ -e ../../../hold ]; then",
    "  echo half > half-written.txt",
    "  echo $$ > ../../../pid.part && mv ../../../pid.part ../../../pid",
    "  sleep 50",
    "fi",
    "echo 'Titles are trimmed.' >> CHANGES.md",
  ].join("\n"));
  const engine = spawn(process.execPath, [CLI, "run", "--project", "greeter", "--ticket", box.ticket("GR-20"), "--factory", box.factory, "--data", box.data], { env: clean(), stdio: "ignore" });
  await appears(box.data, "pid");
  const exited = new Promise((resolve) => engine.on("exit", resolve));
  engine.kill("SIGKILL");
  await exited;
  const leftover = Number(readFileSync(join(box.data, "pid"), "utf8"));
  assert.ok(running(leftover), "the step's command outlives the killed engine");

  rmSync(join(box.data, "hold"));
  const resumed = box.cli(["run", "--resume"]);
  const [run] = runsIn(resumed.out);
  assert.equal(run?.state, "delivered", resumed.err + resumed.out);
  assert.equal(running(leftover), false);

  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const events = await store.events(run!.id);
  await store.close();
  const started = events.filter((e) => e.type === "step.started").map((e) => `${e.step}#${e.attempt}`);
  assert.deepEqual(started, ["setup#1", "baseline#1", "implement#1", "implement#2", "verify#1"]);
  assert.equal(events.filter((e) => e.type === "step.interrupted").length, 1);
  assert.equal(events.filter((e) => e.type === "run.resumed").length, 1);
  assert.equal(readFileSync(join(box.data, "executed"), "utf8"), "implement\nimplement\n");
  const workspace = join(box.data, "runs", run!.id, "workspace");
  assert.equal(existsSync(join(workspace, "half-written.txt")), false, "the step started again from a known tree");
  assert.equal(git(workspace, "show", "refs/foundry/steps/3:CHANGES.md"), "Titles are trimmed.");
});
