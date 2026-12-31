// Intent: CNV-168 - "Two saved versions can be compared in statistics and on the web page": a plain folder's saved
// versions are shown and compared like commits, numbered by when each was first saved, with the files that differ; the
// page asks git for nothing when the factory is a plain folder.
import assert from "node:assert/strict";
import { cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { LastGood } from "@conveyor/kernel";
import { serveView } from "@conveyor/web";
import { plainVersions, sandbox } from "../../kernel/test/support.ts";

let box: ReturnType<typeof sandbox>;
let made: Awaited<ReturnType<typeof plainVersions>>;
let view: Awaited<ReturnType<typeof serveView>>;

const get = async (path: string) => {
  const response = await fetch(new URL(path, view.url));
  assert.equal(response.status, 200, path);
  return response.json() as Promise<any>;
};

before(async () => {
  box = sandbox();
  made = await plainVersions(box);
  view = await serveView({ dataDir: box.data, factory: made.plain });
});
after(() => {
  view.server.closeAllConnections();
  view.server.close();
});

test("stats --compare takes two saved versions and lists the files that differ", () => {
  const printed = made.cli("stats", "--compare", made.first, made.second);
  assert.equal(printed.code, 0, printed.err);
  assert.match(printed.out, new RegExp(`^A = ${made.first.slice(0, 19)}  B = ${made.second.slice(0, 19)}$`, "m"));
  assert.match(printed.out, /^A = folder-[0-9a-f]{12}  /m);
  assert.match(printed.out, /\nfiles that differ\n  workflows\/fix-and-test\.ts\n/);

  const grouped = made.cli("stats", "--by", "commit");
  assert.equal(grouped.code, 0, grouped.err);
  assert.match(grouped.out, new RegExp(`^  commit=${made.first.slice(0, 19)}$`, "m"));

  const json = made.cli("stats", "--compare", made.first.slice(0, 16), made.second, "--json");
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(JSON.parse(json.out).files, ["workflows/fix-and-test.ts"]);
});

test("the metrics page numbers saved versions by when each was first saved and compares them", async () => {
  assert.ok(!existsSync(join(made.plain, ".git")));
  const data = await get("/api/metrics?project=");
  assert.deepEqual(data.versions.map((v: any) => [v.number, v.id, v.subject]), [[1, made.first, null], [2, made.second, null]]);
  const { older, newer, commits, files } = data.compare;
  assert.deepEqual([older.id, newer.id, older.runs, newer.runs], [made.first, made.second, 1, 1]);
  assert.deepEqual([commits, files], [null, ["workflows/fix-and-test.ts"]]);

  const printed = made.cli("stats", "--compare", made.first, made.second);
  const rate = /^    deliveryRate\s+(\S+)\s+(\S+)$/m.exec(printed.out);
  assert.deepEqual([older.metrics.deliveryRate.text, newer.metrics.deliveryRate.text], [rate?.[1], rate?.[2]]);
  assert.deepEqual([rate?.[1], rate?.[2]], ["100%", "100%"]);

  const chosen = await get(`/api/metrics?project=&older=${made.second}&newer=${made.first}`);
  assert.deepEqual(chosen.compare.files, ["workflows/fix-and-test.ts"]);
});

test("the workflows tab lists the plain folder's projects without git", async () => {
  const listed = await get("/api/workflows");
  assert.ok(listed.projects.some((p: { id: string }) => p.id === "greeter"), JSON.stringify(listed));
});

// Intent: CNV-176 - the service's page lists workflows from the last good version it was given, not the broken files.
test("the workflows tab lists from the definitions it is given while the folder is broken", async () => {
  const plain = join(box.base, "watched");
  cpSync(made.plain, plain, { recursive: true });
  const factory = new LastGood({ root: plain, dataDir: box.data });
  await factory.current();
  writeFileSync(join(plain, "projects/greeter.ts"), "export default {{ broken");
  const given = await serveView({ dataDir: box.data, factory: plain, definitions: () => factory.current() });
  try {
    const listed = await (await fetch(new URL("/api/workflows", given.url))).json() as any;
    assert.ok(listed.projects.some((p: { id: string }) => p.id === "greeter"), JSON.stringify(listed));
    assert.match(factory.problem()!.errors.join("\n"), /greeter\.ts/);
  } finally {
    given.server.closeAllConnections();
    given.server.close();
  }
});
