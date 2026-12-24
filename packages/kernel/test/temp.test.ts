// Intent: the folders Conveyor's processes and tests make in the computer's temporary folder filled it. A process's
// folders go when it ends, whether it finished, failed or was stopped; a killed one's go with the next process; a live
// process's stay. Real processes, each test in a temporary folder of its own.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { alive } from "@conveyor/kernel";
import { scratch } from "./scratch.ts";
import { appears } from "./support.ts";

const HELPER = new URL("scratch.ts", import.meta.url).href;

/** A process that makes a folder with a file in it through the tests' helper, says where, then runs `then`. */
async function maker(tmp: string, then: string) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval",
    `import { writeFileSync } from "node:fs"; import { scratch } from ${JSON.stringify(HELPER)}; const dir = scratch("cache"); writeFileSync(dir + "/f", "x"); process.stdout.write(dir); ${then}`,
  ], { env: { ...process.env, TMPDIR: tmp }, stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(child, "exit");
  const [dir] = await once(child.stdout, "data");
  return { child, exited, dir: String(dir) };
}
const WAIT = "setInterval(() => {}, 1000);";

test("a process that finishes or fails leaves no folder", async () => {
  for (const [then, code] of [["", 0], ["throw new Error('a failed test');", 1], ["process.exit(3);", 3]] as const) {
    const tmp = scratch("tmp");
    const { exited, dir } = await maker(tmp, then);
    assert.ok(dir.startsWith(tmp));
    assert.deepEqual(await exited, [code, null]);
    assert.deepEqual(readdirSync(tmp), [], then);
  }
});

test("a process stopped by a signal leaves no folder", async () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const tmp = scratch("tmp");
    const { child, exited } = await maker(tmp, WAIT);
    child.kill(signal);
    await exited;
    assert.deepEqual(readdirSync(tmp), [], signal);
  }
});

test("a test file that outlives its stopped runner leaves no folder", async () => {
  const tmp = scratch("tmp");
  const file = join(tmp, "busy.test.mjs");
  // Tests that never give way, as those that run the command line are: no signal is seen between them.
  writeFileSync(file, `import { test } from "node:test"; import { writeFileSync } from "node:fs"; import { scratch } from ${JSON.stringify(HELPER)};
scratch("cache"); writeFileSync(${JSON.stringify(join(tmp, "pid"))}, String(process.pid));
for (let i = 0; i < 30; i++) test("t" + i, () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); });\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp };
  delete env.NODE_TEST_CONTEXT;
  const runner = spawn(process.execPath, ["--test", file], { env, stdio: "ignore" });
  await appears(tmp, "pid", AbortSignal.timeout(20_000));
  const pid = Number(readFileSync(join(tmp, "pid"), "utf8"));
  runner.kill("SIGTERM");
  await once(runner, "exit");
  const limit = Date.now() + 20_000;
  while (alive(pid, null) && Date.now() < limit) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith("conveyor-tmp-")), []);
});

test("a killed process's folder goes with the next process, and a live one's and anything else stay", async (t) => {
  const tmp = scratch("tmp");
  mkdirSync(join(tmp, "conveyor-cache-AbCdEf"));
  const live = await maker(tmp, WAIT);
  t.after(() => void live.child.kill("SIGKILL"));
  const killed = await maker(tmp, WAIT);
  killed.child.kill("SIGKILL");
  await killed.exited;
  assert.ok(existsSync(killed.dir), "nothing could remove it when it was killed");
  await (await maker(tmp, "")).exited;
  assert.equal(existsSync(killed.dir), false);
  assert.ok(existsSync(join(live.dir, "f")));
  assert.equal(readdirSync(tmp).length, 2, "the live process's folder and the one that is not a process's");
});
