// Intent: CNV-176 - "Project changes apply without a restart": a service whose plain factory folder is broken, with no
// last good version, does not start and says why; `convey status` prints what is wrong with the folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { writeHealth } from "@conveyor/kernel";
import { clean } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const CLI = fileURLToPath(new URL("../src/conveyor.ts", import.meta.url));
const convey = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: clean(), timeout: 60_000 });

test("a service with a broken folder and no last good version does not start", () => {
  const base = scratch("factory-watch");
  const empty = join(base, "empty");
  mkdirSync(empty);
  const served = convey("serve", "--executor", "local", "--port", "0", "--factory", empty, "--data", join(base, "data"));
  assert.notEqual(served.status, 0);
  assert.match(served.stderr, /does not validate, and there is no last good version/);
  assert.match(served.stderr, /holds no factory/);
});

test("convey status prints each error of a factory folder that does not validate", () => {
  const base = scratch("factory-watch");
  const data = join(base, "data");
  mkdirSync(data);
  const using = `folder-${"b".repeat(64)}`;
  writeHealth(data, { pid: 1, writtenAt: Date.now(), polls: [], diskBytes: null, factory: { errors: ["factory/projects/a.ts: Unexpected token", "project \"b\": no workflow"], using, at: Date.now() } });
  const status = convey("status", "--factory", base, "--data", data);
  assert.match(status.stdout, /factory folder does not validate; using the last good version folder-b{12}: factory\/projects\/a\.ts: Unexpected token \(\+1 more\)/);
  assert.match(status.stdout, /^ {2}factory: factory\/projects\/a\.ts: Unexpected token$/m);
  assert.match(status.stdout, /^ {2}factory: project "b": no workflow$/m);
});
