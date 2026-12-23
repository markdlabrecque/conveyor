// Intent: the first part of renaming Foundry to Conveyor - "Foundry's code accepts the name Conveyor beside
// Foundry everywhere a name is stored or read outside the code", for the marks on images, containers, networks
// and volumes. Docker is played by a script on PATH that answers for the arguments it is given and records them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { processStart } from "@foundry/kernel";
import { DockerExecutor, foundryImages } from "@foundry/sandbox";
import { scratch } from "../../kernel/test/scratch.ts";

function playDocker(t: TestContext, answers: string): () => string[] {
  const dir = scratch("docker");
  const log = join(dir, "log");
  writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n${answers}\nesac\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  t.after(() => void (process.env.PATH = path));
  return () => readFileSync(log, "utf8").trim().split("\n");
}

test("images marked under either name are listed for cleanup", async (t) => {
  playDocker(t, `
  "image ls"*"label=foundry.owned=1") echo sha256:aaaa ;;
  "image ls"*"label=conveyor.owned=1") echo sha256:bbbb ;;
  "image inspect"*sha256:aaaa*sha256:bbbb)
    echo '{"Id":"sha256:aaaa","Created":"2026-12-01T09:00:00Z","RepoTags":["foundry/env:aaaa"]}'
    echo '{"Id":"sha256:bbbb","Created":"2026-12-02T09:00:00Z","RepoTags":["conveyor/env:bbbb"]}' ;;`);
  assert.deepEqual((await foundryImages.list()).map((image) => image.tags[0]), ["foundry/env:aaaa", "conveyor/env:bbbb"]);
});

test("a sweep removes what a gone engine left under either mark, and leaves a live engine's alone", async (t) => {
  const gone = spawnSync("true").pid;
  const live = `${process.pid}:${processStart(process.pid)}`;
  const asked = playDocker(t, `
  "ps "*"label=foundry.run") echo old-run ;;
  "ps "*"label=conveyor.run") echo new-run; echo live-run ;;
  "inspect "*"foundry.owner"*"conveyor.owner"*" live-run") echo '${live}' ;;
  "inspect "*"foundry.owner"*"conveyor.owner"*-run) echo '${gone}:1' ;;`);
  await new DockerExecutor().sweep();
  assert.deepEqual(asked().filter((line) => line.startsWith("rm ")).sort(), ["rm --force --volumes new-run", "rm --force --volumes old-run"]);
});
