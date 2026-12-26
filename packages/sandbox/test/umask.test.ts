// Intent: CNV-59 - files that commands Conveyor runs in a work container or box create are writable only by
// their owner, even where `docker exec` starts them with umask 0000. The wrapper is run here on the host, under umask 000.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withUmask } from "../src/executor.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const open = (args: string[], cwd?: string) =>
  spawnSync("sh", ["-c", 'umask 000; exec "$@"', "sh", ...withUmask(args)], { encoding: "utf8", ...(cwd && { cwd }) });

test("a wrapped command runs with umask 0022 and gets its arguments unchanged", () => {
  const result = open(["sh", "-c", 'umask; printf "%s" "$1"', "sh", "a b"]);
  assert.equal(result.stdout, "0022\na b");
});

test("a wrapped command's exit code is passed through", () => {
  assert.equal(open(["sh", "-c", "exit 7"]).status, 7);
});

test("a file a wrapped command creates is writable only by its owner", () => {
  const dir = scratch("umask");
  assert.equal(open(["touch", "f"], dir).status, 0);
  assert.equal(statSync(join(dir, "f")).mode & 0o777, 0o644);
});
