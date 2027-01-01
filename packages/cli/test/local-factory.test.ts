// Intent: CNV-163 - "upgrading Conveyor can no longer drop a project". The service's factory is a plain folder in its
// data folder, filled once from the factory it ran before and never overwritten after.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { factoryHolder, holdFactory, loadDefinitions, lockPath, repoPath, validate } from "@conveyor/kernel";
import { confirmFill, fillLocal, localFactory, namedFactory, readsPlainFolders, serveFactory, usesLocalFactory } from "../src/local-factory.ts";
import { write } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

/** A data folder with two version copies: the old one has a project the new one lacks. */
function installed() {
  const data = join(scratch("local-factory"), "data");
  const copy = (commit: string) => join(data, "versions", commit.slice(0, 12));
  write(copy(OLD), {
    "factory/projects/kept.ts": "// the project only the old version has\n",
    "factory/workflows/flow.yaml": "id: flow\n",
    "factory/mcp.ts": "export default [];\n",
    "factory/bench/case/ticket.json": "{}\n",
  });
  write(copy(NEW), { "factory/workflows/flow.yaml": "id: flow\n", "packages/cli/src/local-factory.ts": "\n" });
  writeFileSync(join(data, "service.json"), JSON.stringify({ source: data, factory: null, current: NEW, previous: OLD }));
  return { data, copy, local: localFactory(data) };
}

// Intent: CNV-165, "Conveyor's repository no longer defines anyone's real projects ... A fresh install is complete when it validates."
test("a fresh install, filled from this repository's factory, holds only the made-up projects and validates", async () => {
  const local = join(scratch("fresh-install"), "factory");
  fillLocal(fileURLToPath(new URL("../../..", import.meta.url)), local);
  assert.equal(existsSync(join(local, "bench")), false, "bench/ is not copied");
  const { definitions } = await loadDefinitions(local);
  assert.deepEqual(definitions.loadErrors, []);
  assert.deepEqual(validate(definitions), []);
  assert.deepEqual(Object.keys(definitions.projects).sort(), ["pilot", "sample"]);
  for (const id of ["conveyor", "converse", "pi-dispatcher", "pi-voice-mode", "fleet", "registry", "seymour"]) {
    assert.equal(existsSync(join(local, "projects", `${id}.ts`)), false, id);
  }
});

test("a --factory in the versions folder means the local folder, filled from the version that ran before", () => {
  const { data, copy, local } = installed();
  const served = serveFactory(copy(NEW), data);
  assert.deepEqual(served, { root: local, alias: copy(NEW), filled: true });
  assert.equal(readFileSync(join(local, "projects", "kept.ts"), "utf8"), "// the project only the old version has\n", "the project the new version lacks is kept");
  assert.ok(existsSync(join(local, "mcp.ts")));
  assert.equal(existsSync(join(local, "bench")), false, "bench/ is not copied");
  // Relative paths name the same files as when the old copy was the factory, also once that copy is gone.
  assert.equal(repoPath(local, data, "../shop"), repoPath(copy(OLD), data, "../shop"));
  assert.equal(repoPath(local, data, "./.conveyor/mirrors/shop"), join(data, "mirrors", "shop"));
});

test("a confirmed folder is never overwritten: a second upgrade leaves local edits as they are", () => {
  const { data, copy, local } = installed();
  serveFactory(copy(NEW), data);
  confirmFill(local);
  writeFileSync(join(local, "projects", "kept.ts"), "// edited here\n");
  writeFileSync(join(data, "service.json"), JSON.stringify({ source: data, factory: null, current: OLD, previous: NEW }));
  assert.deepEqual(serveFactory(copy(OLD), data), { root: local, alias: copy(OLD) });
  assert.equal(readFileSync(join(local, "projects", "kept.ts"), "utf8"), "// edited here\n");
  assert.equal(existsSync(join(local, ".unconfirmed")), false);
});

test("a fill that was never confirmed is discarded and filled again", () => {
  const { data, copy, local } = installed();
  serveFactory(copy(NEW), data);
  writeFileSync(join(local, "projects", "half.ts"), "// made before the start failed\n");
  assert.equal(serveFactory(copy(NEW), data).filled, true);
  assert.deepEqual(readdirSync(join(local, "projects")), ["kept.ts"]);
});

test("a factory named outside the versions folder is used as it is and never copied", () => {
  const { data, local } = installed();
  const outside = join(data, "..", "mine");
  mkdirSync(join(outside, "projects"), { recursive: true });
  assert.deepEqual(serveFactory(outside, data), { root: outside });
  assert.equal(existsSync(local), false);
  assert.equal(namedFactory(data, outside), outside);
  for (const none of [null, undefined, local, join(data, "versions", "aaaaaaaaaaaa"), join(data, "versions", "x", "deeper")]) assert.equal(namedFactory(data, none), null, String(none));
});

test("what a version copy can do is told by its files", () => {
  const { copy } = installed();
  assert.equal(usesLocalFactory(copy(NEW)), true);
  assert.equal(usesLocalFactory(copy(OLD)), false);
  write(copy(OLD), { "packages/kernel/src/load.ts": "export function isPlainFactory() {}\n" });
  assert.equal(readsPlainFolders(copy(OLD)), true);
  assert.equal(readsPlainFolders(copy(NEW)), false);
});

test("the copy the unit names is held too, so an older convey's health check finds this process", (t) => {
  const { data, copy } = installed();
  const before = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(data, "..", "run");
  t.after(() => (before === undefined ? delete process.env.XDG_RUNTIME_DIR : (process.env.XDG_RUNTIME_DIR = before)));
  const release = holdFactory(lockPath(copy(NEW)), copy(NEW), data);
  assert.equal(factoryHolder(copy(NEW))?.pid, process.pid);
  assert.equal(existsSync(join(data, "serve.lock")), false, "only the factory's lock");
  release();
  assert.equal(factoryHolder(copy(NEW)), null);
});
