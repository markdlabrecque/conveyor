// Intent: a fault of the first real run. With the service installed, `foundry stats` run from a checkout printed
// only its headings: it read the checkout's empty .foundry, not the service's data folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { clean, sandbox, write } from "../../kernel/test/support.ts";

const CLI = fileURLToPath(new URL("../src/foundry.ts", import.meta.url));

test("stats, replay and gate list read the installed service's runs unless a data folder is named", () => {
  const box = sandbox();
  const made = box.cli(["run", "--project", "handbook", "--ticket", box.ticket("HB-9")]);
  const run = /^(r-\S+)\s+\S+\s+\S+\s+waiting/m.exec(made.out)?.[1];
  assert.ok(run, made.out + made.err);

  // The service's folders as install leaves them, under a home of the test's own.
  const share = join(box.base, "share");
  const config = join(box.base, "config");
  const unit = "systemd/user/foundry.service";
  mkdirSync(join(share, "foundry"), { recursive: true });
  symlinkSync(box.data, join(share, "foundry", "foundry"));
  write(box.data, { "service.json": JSON.stringify({ source: box.factory, factory: null, current: "25dd7fbdca8b24ed08aa1d49945ef7a6991c1308", previous: null }) });
  write(config, { [unit]: "[Unit]\n" });

  const foundry = (args: string[], more: NodeJS.ProcessEnv = {}) => {
    const env: NodeJS.ProcessEnv = { ...clean(), XDG_DATA_HOME: share, XDG_CONFIG_HOME: config };
    delete env.FOUNDRY_HOME;
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: box.factory, encoding: "utf8", env: { ...env, ...more }, timeout: 60_000 });
    return { out: result.stdout, err: result.stderr };
  };
  const runs = (result: { out: string; err: string }) => {
    assert.ok(result.out, result.err);
    return (JSON.parse(result.out).runs as { measures: { runs: number } }[]).map((row) => row.measures.runs);
  };
  const stats = ["stats", "--json"];

  assert.deepEqual(runs(foundry(stats)), [1]);
  assert.match(foundry(["replay", run]).out, /: the same, /);
  assert.ok(foundry(["gate", "list"]).out.startsWith(`${run}  approve`));

  const other = join(box.base, "other");
  assert.deepEqual(runs(foundry([...stats, "--data", other])), [], "--data wins");
  assert.deepEqual(runs(foundry(stats, { FOUNDRY_HOME: other })), [], "FOUNDRY_HOME wins");
  rmSync(join(config, unit));
  assert.deepEqual(runs(foundry(stats)), [], "after an uninstall, which keeps the data, the checkout's folder is read again");
});
