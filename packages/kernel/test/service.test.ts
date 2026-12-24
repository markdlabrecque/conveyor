// Intent: piece 6 of Conveyor's second plan - "a second poller is refused and says
// who holds it", "a killed service restarts and finishes its run" (here: the next
// process resumes a run it did not start, not from a tracker), a graceful stop
// that starts no step and leaves the run for the next process, "cleanup keeps a
// waiting run", never the journal, and a journal backup before each upgrade.
// Real processes, git and journal; the steps are shell commands.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SqliteJournal } from "@conveyor/kernel";
import { appears, clean, runsIn, sandbox, write, type Sandbox } from "./support.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));

const alive = (pid: number) => {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

/** The lock lives under XDG_RUNTIME_DIR, kept in the test's own folder. */
const env = (box: Sandbox) => ({ ...clean(), XDG_RUNTIME_DIR: join(box.base, "run") });

interface Served {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<number | null>;
}

function serve(t: TestContext, box: Sandbox, ...more: string[]): Served {
  const child = spawn(process.execPath, [CLI, "serve", "--port", "0", "--stop-seconds", "2", "--factory", box.factory, "--data", box.data, ...more], { env: env(box) });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => (out += d));
  child.stderr.on("data", (d: Buffer) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  t.after(() => void child.kill("SIGKILL"));
  return { child, out: () => out, err: () => err, exited };
}

const until = async (what: () => boolean | Promise<boolean>, why: string) => {
  const deadline = Date.now() + 30_000;
  while (!(await what())) {
    assert.ok(Date.now() < deadline, `timed out: ${why}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

async function journal<T>(box: Sandbox, read: (store: SqliteJournal) => Promise<T>): Promise<T> {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}

/** A run that was started by `convey run` and killed mid-step: unfinished, with no ticket tracker behind it. */
async function interruptedRun(t: TestContext, box: Sandbox, id: string): Promise<string> {
  write(box.data, { hold: "" });
  box.scripts([
    "echo $$ > ../../../pid.part && mv ../../../pid.part ../../../pid",
    "if [ -e ../../../hold ]; then sleep 50; fi",
    "echo 'Titles are trimmed.' >> CHANGES.md",
  ].join("\n"));
  const engine = spawn(process.execPath, [CLI, "run", "--project", "greeter", "--ticket", box.ticket(id), "--factory", box.factory, "--data", box.data], { env: env(box), stdio: "ignore" });
  t.after(() => void engine.kill("SIGKILL"));
  await appears(box.data, "pid", t.signal);
  const exited = new Promise((resolve) => engine.on("exit", resolve));
  engine.kill("SIGKILL");
  await exited;
  rmSync(join(box.data, "pid"));
  return journal(box, async (store) => (await store.runs()).find((r) => r.ticket === id)!.runId);
}

const finishedState = (box: Sandbox, runId: string) =>
  journal(box, async (store) => (await store.events(runId)).find((e) => e.type === "run.finished")?.payload.state ?? null);

test("a second process serving the same factory is refused, and names the one that holds it", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const first = serve(t, box);
  await until(() => first.out().includes("mcp:"), "the first server starts");
  const second = serve(t, box);
  assert.equal(await second.exited, 1);
  assert.match(second.err(), new RegExp(`already serving this factory: pid ${first.child.pid}\\b`));

  const status = spawnSync(process.execPath, [CLI, "status", "--factory", box.factory, "--data", box.data], { encoding: "utf8", env: env(box) });
  assert.equal(status.status, 0);
  assert.match(status.stdout, new RegExp(`serving: pid ${first.child.pid}\\b`));

  first.child.kill("SIGTERM");
  assert.equal(await first.exited, 0);
  // A lock the stopped process released is free; one a killed process left behind is taken over.
  const third = serve(t, box);
  await until(() => third.out().includes("mcp:"), "a later server starts");
  third.child.kill("SIGKILL");
  await third.exited;
  const fourth = serve(t, box);
  await until(() => fourth.out().includes("mcp:"), "a server starts over a killed one's lock");
});

// Intent: a bug - a signal sent as soon as `convey serve` had printed its address was dropped, and the server ran on.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`a ${signal} sent as soon as the address is printed stops the server`, { timeout: 30_000 }, async (t) => {
    const served = serve(t, sandbox());
    served.child.stdout!.once("data", () => served.child.kill(signal));
    assert.equal(await served.exited, 0, served.err());
    assert.match(served.out(), /^runs: .*\n[^]*\nstopped\n$/);
  });
}

test("the next process resumes a run it did not start and finishes it", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  const runId = await interruptedRun(t, box, "GR-30");
  assert.equal(await finishedState(box, runId), null);
  rmSync(join(box.data, "hold"));
  const served = serve(t, box);
  await until(async () => (await finishedState(box, runId)) !== null, "the run finishes");
  assert.equal(await finishedState(box, runId), "delivered");
  served.child.kill("SIGTERM");
  assert.equal(await served.exited, 0);
});

test("a stop starts no step, abandons one under way at its limit, and the next process finishes the run", { timeout: 90_000 }, async (t) => {
  const box = sandbox();
  const runId = await interruptedRun(t, box, "GR-31");
  const served = serve(t, box);
  // The step runs again from its start, and holds.
  await appears(box.data, "pid", t.signal);
  const pid = Number(readFileSync(join(box.data, "pid"), "utf8"));
  assert.ok(alive(pid));
  const asked = Date.now();
  served.child.kill("SIGTERM");
  assert.equal(await served.exited, 0, served.err());
  assert.ok(Date.now() - asked < 15_000, "stopped within its limit and the teardown");
  assert.equal(alive(pid), false, "the step's command is stopped");
  assert.equal(await finishedState(box, runId), null, "the run is left for the next process, not ended");
  const events = await journal(box, (store) => store.events(runId));
  assert.equal(events.filter((e) => e.type === "step.finished" && e.step === "implement").length, 0, "an abandoned step is not recorded as a failure");

  rmSync(join(box.data, "hold"));
  const next = serve(t, box);
  await until(async () => (await finishedState(box, runId)) !== null, "the run finishes");
  assert.equal(await finishedState(box, runId), "delivered");
  next.child.kill("SIGTERM");
  await next.exited;
});

test("cleanup removes an old run's files and keeps a waiting run's, and the journal stays whole", async () => {
  const box = sandbox();
  box.scripts("echo 'Titles are trimmed.' >> CHANGES.md");
  const done = runsIn(box.cli(["run", "--project", "greeter", "--ticket", box.ticket("GR-32")]).out)[0]!;
  box.scripts("printf '\\n[Travel](travel.md)\\n' >> index.md");
  const waiting = runsIn(box.cli(["run", "--project", "handbook", "--ticket", box.ticket("HB-32")]).out)[0]!;
  assert.deepEqual([done.state, waiting.state], ["delivered", "waiting"]);
  const before = await journal(box, async (store) => [(await store.events(done.id)).length, (await store.events(waiting.id)).length]);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const dry = box.cli(["clean", "--workspaces", "1ms", "--artifacts", "1ms", "--dry-run"]);
  assert.match(dry.out, /would remove .* 1 runs/);
  assert.ok(existsSync(join(box.data, "runs", done.id)), "a dry run removes nothing");

  const result = box.cli(["clean", "--workspaces", "1ms", "--artifacts", "1ms"]);
  assert.equal(result.code, 0, result.err);
  assert.equal(existsSync(join(box.data, "runs", done.id)), false);
  assert.ok(existsSync(join(box.data, "runs", waiting.id, "workspace")), "a waiting run keeps its workspace");
  assert.ok(readdirSync(join(box.data, "runs", waiting.id, "artifacts")).length > 0, "and its artifacts");
  assert.ok(existsSync(join(box.data, "journal.sqlite")));
  const after = await journal(box, async (store) => [(await store.events(done.id)).length, (await store.events(waiting.id)).length]);
  assert.deepEqual(after, before, "no event is removed");
  // A folder that is not a run of the journal is not Conveyor's to remove.
  mkdirSync(join(box.data, "runs", "someone-elses"), { recursive: true });
  box.cli(["clean", "--workspaces", "1ms", "--artifacts", "1ms"]);
  assert.ok(existsSync(join(box.data, "runs", "someone-elses")));
});

// Intent: a bug - `status` asked of a service that had just started failed with "no such table: runs". The journal
// is a file before it has tables.
test("status of a journal that has no tables yet counts no runs", () => {
  const box = sandbox();
  mkdirSync(box.data, { recursive: true });
  writeFileSync(join(box.data, "journal.sqlite"), "");
  const status = box.cli(["status"]);
  assert.equal(status.err, "");
  assert.match(status.out, /0 queued, 0 running, 0 waiting/);
});

test("the journal is copied before a different version of Conveyor first starts", { timeout: 60_000 }, async (t) => {
  const box = sandbox();
  box.cli(["run", "--project", "greeter", "--ticket", box.ticket("GR-33")]);
  writeFileSync(join(box.data, "engine-version"), "0.0.1\n");
  const served = serve(t, box);
  await until(() => served.out().includes("mcp:"), "the server starts");
  const [copy] = readdirSync(join(box.data, "backups"));
  assert.match(copy!, /^journal-0\.0\.1-to-/);
  const events = await journal(box, async (store) => (await store.runs()).length);
  const backup = new SqliteJournal(join(box.data, "backups", copy!), Date.now, { readOnly: true });
  assert.equal((await backup.runs()).length, events);
  await backup.close();
  assert.match(served.out(), /backed up before the upgrade/);
  served.child.kill("SIGTERM");
  await served.exited;
});
