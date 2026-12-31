// Intent: CNV-176 - "Project changes apply without a restart": a service's plain factory folder is reloaded when it
// changes; a folder that does not validate leaves the last good version in use, also after a restart, and says what is
// wrong; with no last good version it is an error. A git factory is not watched.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { healthLine, LastGood, lastGoodPath, versionsFolder, watchesFolder, type FactoryProblem } from "@conveyor/kernel";
import { sandbox } from "./support.ts";

const FIXTURE = fileURLToPath(new URL("fixtures/factory", import.meta.url));

function plainFolder() {
  const box = sandbox();
  const plain = join(box.base, "plain");
  cpSync(FIXTURE, plain, { recursive: true });
  return { box, plain };
}

const ADDED = `import { project } from "@conveyor/kernel";
export default project("extra", { repo: "../greeter", environment: "node-24", gates: [{ name: "test", run: "true" }], workflow: "fix-and-test" });
`;

test("a valid folder is saved and named, and a broken file leaves that version in use, also after a restart", async () => {
  const { box, plain } = plainFolder();
  const problems: (FactoryProblem | null)[] = [];
  const factory = new LastGood({ root: plain, dataDir: box.data, onProblem: (p) => problems.push(p) });
  const good = await factory.current();
  assert.ok(good.commit?.startsWith("folder-"));
  assert.equal(readFileSync(lastGoodPath(box.data), "utf8"), good.commit);
  assert.ok(readFileSync(join(versionsFolder(box.data), good.commit!, "projects/greeter.ts"), "utf8").includes("greeter"));
  assert.equal(factory.problem(), null);
  assert.equal(await factory.current(), good, "an unchanged folder is not loaded again");

  writeFileSync(join(plain, "projects/added.ts"), ADDED);
  const added = await factory.current();
  assert.ok(Object.hasOwn(added.definitions.projects, "extra"), "a project added to the folder is there at the next look");
  assert.equal(readFileSync(lastGoodPath(box.data), "utf8"), added.commit);

  writeFileSync(join(plain, "projects/greeter.ts"), "export default {{ broken");
  const kept = await factory.current();
  assert.equal(kept.commit, added.commit);
  assert.ok(Object.hasOwn(kept.definitions.projects, "greeter"));
  const problem = factory.problem()!;
  assert.equal(problem.using, added.commit);
  assert.match(problem.errors.join("\n"), /greeter\.ts/);
  assert.deepEqual(problems.map((p) => p?.using ?? null), [added.commit]);

  const restarted = new LastGood({ root: plain, dataDir: box.data });
  const again = await restarted.current();
  assert.equal(again.commit, added.commit);
  assert.ok(Object.hasOwn(again.definitions.projects, "extra"));
  assert.equal(restarted.problem()?.using, added.commit);

  rmSync(join(plain, "projects/added.ts"));
  cpSync(join(FIXTURE, "projects/greeter.ts"), join(plain, "projects/greeter.ts"));
  const fixed = await factory.current();
  assert.equal(fixed.commit, good.commit);
  assert.ok(!Object.hasOwn(fixed.definitions.projects, "extra"), "a removed project is gone");
  assert.equal(factory.problem(), null);
  assert.equal(problems.at(-1), null);
});

test("a missing or empty folder is broken; a folder with no projects is valid; broken with no last good version throws", async () => {
  const { box, plain } = plainFolder();
  const missing = join(box.base, "missing");
  await assert.rejects(new LastGood({ root: missing, dataDir: box.data }).current(), /does not exist[\s\S]*no last good version|no last good version[\s\S]*does not exist/);
  const empty = join(box.base, "empty");
  mkdirSync(empty);
  await assert.rejects(new LastGood({ root: empty, dataDir: box.data }).current(), /no last good version[\s\S]*holds no factory/);
  writeFileSync(join(plain, "projects/greeter.ts"), "export default {{ broken");
  await assert.rejects(new LastGood({ root: plain, dataDir: box.data }).current(), /no last good version/);

  rmSync(join(plain, "projects"), { recursive: true });
  mkdirSync(join(plain, "projects"));
  const none = new LastGood({ root: plain, dataDir: box.data });
  const loaded = await none.current();
  assert.deepEqual(Object.keys(loaded.definitions.projects), []);
  assert.equal(none.problem(), null);

  const gone = new LastGood({ root: missing, dataDir: box.data });
  assert.equal((await gone.current()).commit, loaded.commit);
  assert.match(gone.problem()!.errors[0]!, /does not exist/);
  const blank = new LastGood({ root: empty, dataDir: box.data });
  assert.equal((await blank.current()).commit, loaded.commit);
  assert.match(blank.problem()!.errors[0]!, /holds no factory/);
});

test("checks beyond validate also make a folder broken, and calls at the same time share one load", async () => {
  const { box, plain } = plainFolder();
  let fail = false;
  const factory = new LastGood({ root: plain, dataDir: box.data, check: async () => (fail ? ["mcp: the lock does not match"] : []) });
  const [a, b] = await Promise.all([factory.current(), factory.current()]);
  assert.equal(a, b);
  fail = true;
  writeFileSync(join(plain, "projects/added.ts"), ADDED);
  assert.equal((await factory.current()).commit, a.commit);
  assert.deepEqual(factory.problem()!.errors, ["mcp: the lock does not match"]);
  fail = false;
  const after = await factory.current();
  assert.notEqual(after.commit, a.commit);
  assert.equal(factory.problem(), null);
});

test("a git factory is not watched; a plain, missing or empty folder is", () => {
  const { box, plain } = plainFolder();
  assert.equal(watchesFolder(box.factory), false);
  assert.equal(watchesFolder(plain), true);
  assert.equal(watchesFolder(join(box.base, "nothing")), true);
});

test("the health line says the folder does not validate and which version is used", () => {
  const using = `folder-${"a".repeat(64)}`;
  const line = healthLine({ queued: 0, running: 0, waiting: 0 }, { pid: 1, writtenAt: 0, polls: [], diskBytes: null, factory: { errors: ["first", "second"], using, at: 0 } }, 0);
  assert.match(line, new RegExp(`factory folder does not validate; using the last good version folder-a{12}: first \\(\\+1 more\\)$`));
});
