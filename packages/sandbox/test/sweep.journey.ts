// Intent: the sandbox's done-when "killing the engine mid-run leaves nothing
// after the next start's sweep", the plan's "teardown always runs", and that the
// sweep leaves a live engine's runs alone.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { command, SqliteJournal, workflow } from "@conveyor/kernel";
import { DockerExecutor } from "@conveyor/sandbox";
import { clean, write } from "../../kernel/test/support.ts";
import { DOCKER, objects, sandbox } from "./support.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));

/** Resolves once Docker reports a command starting that holds these words. */
function started(words: string, signal: AbortSignal): Promise<void> {
  const events = spawn("docker", ["events", "--filter", "event=exec_start", "--format", "{{.Action}}"], { signal });
  events.on("error", () => {});
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    createInterface({ input: events.stdout }).on("line", (line) => {
      if (!line.includes(words)) return;
      events.kill();
      resolve();
    });
  });
}

for (const [signalName, sweeps] of [["SIGKILL", true], ["SIGTERM", false]] as const) {
  test(`an engine stopped by ${signalName} mid-run leaves nothing${sweeps ? " after the next start" : ""}`, { timeout: 180_000 }, async (t) => {
    const box = sandbox();
    const marker = `sleep 6${process.pid % 100}.${signalName.length}`;
    write(box.base, { "graph.json": JSON.stringify(workflow("long", { title: "Long", steps: { build: command(marker, { timeout: "5m" }) }, flow: ["build"] })) });
    const running = started(marker, t.signal);
    const engine = spawn(process.execPath, [CLI, "run", "--project", "greeter", "--ticket", box.ticket("SB-2"), "--graph", join(box.base, "graph.json"),
      "--factory", box.factory, "--data", box.data], { env: { ...clean(), ...DOCKER }, stdio: "ignore" });
    t.after(() => void engine.kill("SIGKILL"));
    await running;
    const store = new SqliteJournal(join(box.data, "journal.sqlite"));
    const [run] = await store.runs();
    await store.close();
    assert.equal(objects(run!.runId).length, 5, "a work container, a proxy, two networks and a volume");

    // A live engine's run is left alone.
    await new DockerExecutor().sweep();
    assert.equal(objects(run!.runId).length, 5);

    const exited = new Promise((resolve) => engine.on("exit", resolve));
    engine.kill(signalName);
    await exited;
    if (sweeps) {
      assert.equal(objects(run!.runId).length, 5, "a killed engine could not tear down");
      // The next start sweeps before it does anything for any run.
      const cancelled = box.cli(["cancel", run!.runId], DOCKER);
      assert.match(cancelled.out, /cancelled/, cancelled.err);
    }
    assert.deepEqual(objects(run!.runId), []);
  });
}
