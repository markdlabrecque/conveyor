// Intent: CNV-162 - a plain factory folder, not a git repository, validates and runs; each run saves the version it
// used, so the run replays against that version after the folder has changed. `convey clean` keeps saved versions.
// CNV-168 - two saved versions are compared like commits: the files that differ, and the order in which they were first saved.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { clean as cleanUp, factoryVersion, folderId, loadDefinitions, saveVersion, SqliteJournal, versionFiles, versionSavedAt } from "@conveyor/kernel";
import { clean, runsIn, sandbox } from "./support.ts";

const CLI = fileURLToPath(new URL("../../cli/src/conveyor.ts", import.meta.url));

test("a plain folder validates, runs, saves its version and replays it after an edit", async () => {
  const box = sandbox();
  const plain = join(box.base, "plain");
  cpSync(fileURLToPath(new URL("fixtures/factory", import.meta.url)), plain, { recursive: true });
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [CLI, ...args, "--factory", plain, "--data", box.data], { encoding: "utf8", env: clean(), timeout: 60_000 });
    return { code: result.status ?? -1, out: result.stdout, err: result.stderr };
  };
  const shown = (result: { code: number; out: string; err: string }) => {
    assert.equal(result.code, 0, result.err + result.out);
    return /at (folder-[0-9a-f]{12})$/m.exec(result.out)?.[1];
  };

  const before = shown(cli("validate"));
  assert.ok(before, "validate prints the folder's id");
  const ran = cli("run", "--project", "greeter", "--ticket", box.ticket("GR-1"));
  const [run] = runsIn(ran.out);
  assert.equal(run?.state, "delivered", ran.err + ran.out);
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const manifest = (await store.events(run!.id))[0]!.payload.manifest;
  const id: string = manifest.definitions.commit;
  assert.ok(id.startsWith(before!));
  assert.equal(manifest.definitions.pinned, true);
  assert.ok(existsSync(join(box.data, "factories", id, "workflows/fix-and-test.ts")));

  const path = join(plain, "workflows/fix-and-test.ts");
  writeFileSync(path, readFileSync(path, "utf8").replace('command("sh ../../../change.sh", { timeout: "1m" })', 'command("sh ../../../change.sh", { timeout: "3m" })'));
  const after = shown(cli("validate"));
  assert.ok(after && after !== before);
  assert.equal(shown(cli("validate", "--dirty")), after, "--dirty changes nothing for a plain folder");
  assert.equal(shown(cli("validate", "--commit", id)), before);

  for (const args of [[], ["--definitions", id.slice(0, 16)]]) {
    const same = cli("replay", run!.id, ...args);
    assert.deepEqual([same.code, same.out.trim()], [0, `${run!.id}: the same, 4 step executions, none executed`], same.err);
  }
  const changed = cli("replay", run!.id, "--definitions", after!);
  assert.equal(changed.code, 1);
  assert.match(changed.out, /differs at execution 3: step "implement" would be given a different input \(definition\)/);
  assert.match(cli("replay", run!.id, "--definitions", "folder-").err, /factory version folder- is ambiguous/);
  assert.match(cli("validate", "--commit", "folder-ffff").err, /no saved factory version folder-ffff/);

  const zero = { workspacesMs: 0, artifactsMs: 0, imagesMs: 0 };
  const done = await cleanUp({ store, dataDir: box.data, retention: zero, now: Date.now() + 60_000 });
  await store.close();
  assert.deepEqual(done.artifacts, [run!.id]);
  assert.ok(existsSync(join(box.data, "factories", id)), "clean keeps saved versions");
});

test("two saved versions list the files that differ, in path order, and the first saved is the older", async () => {
  const box = sandbox();
  const plain = join(box.base, "plain");
  cpSync(fileURLToPath(new URL("fixtures/factory", import.meta.url)), plain, { recursive: true });
  const older = await loadDefinitions(plain);
  await saveVersion(box.data, older);
  await delay(20);
  writeFileSync(join(plain, "agents/notes.md"), "Notes.\n");
  writeFileSync(join(plain, "agents/planner.md"), readFileSync(join(plain, "agents/planner.md"), "utf8") + "Be brief.\n");
  rmSync(join(plain, "workflows/docs-change.ts"));
  const newer = await loadDefinitions(plain);
  await saveVersion(box.data, newer);
  const [a, b] = [older.commit!, newer.commit!];

  assert.deepEqual(await versionFiles(box.data, a, b), ["agents/notes.md", "agents/planner.md", "workflows/docs-change.ts"]);
  assert.deepEqual(await versionFiles(box.data, a.slice(0, 20), b, plain), ["agents/notes.md", "agents/planner.md", "workflows/docs-change.ts"]);
  assert.deepEqual(await versionFiles(box.data, b, b), []);
  const [savedA, savedB] = [await versionSavedAt(box.data, a), await versionSavedAt(box.data, b)];
  assert.ok(savedA !== null && savedB !== null && savedA < savedB, `${savedA} < ${savedB}`);
  assert.equal(await versionSavedAt(box.data, `folder-${"f".repeat(64)}`), null);
  assert.equal(await versionSavedAt(box.data, "../factories"), null);
  assert.ok(!existsSync(join(plain, ".git")));
  assert.equal(await factoryVersion(plain), b);
  assert.equal(b, folderId(newer.files!));
});
