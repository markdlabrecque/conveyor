// Intent: CNV-130 - "Before anything costs money, a run checks that all it needs is there and names everything that is
// not": the dump exists and is not empty, files/ exists, pages is not empty, names are unique and safe as file names;
// every failure is listed at once and the run ends needs_person; nothing falls back to empty data or discovered pages.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { finals, preflightCheck, siteOf, type Project } from "@conveyor/kernel";
import { library } from "./stand-ins.ts";
import { commitAll, sandbox, write } from "./support.ts";
import { scratch } from "./scratch.ts";

const PAGES = JSON.stringify({ pages: [{ name: "00-home", path: "/" }, { name: "01-about", path: "/about/" }] });

function snapshot(parts: { dump?: string | null; files?: "folder" | "file" | null } = {}): string {
  const folder = scratch("snapshot");
  const { dump = "\x1f\x8b dump", files = "folder" } = parts;
  if (dump !== null) writeFileSync(join(folder, "db.sql.gz"), dump);
  if (files === "folder") mkdirSync(join(folder, "files"));
  if (files === "file") writeFileSync(join(folder, "files"), "");
  return folder;
}
const site = (folder?: string): Project =>
  ({ type: "project", id: "shop", repo: "../shop", environment: "php", gates: [], workflow: "updates", site: { cms: "wordpress", docroot: ".", ...(folder && { snapshot: folder }) } });
const problems = (folder: string | undefined, list: string | null, project = site(folder)) => preflightCheck({ project, list }).problems;
const only = (folder: string | undefined, list: string | null, expected: RegExp) => {
  const found = problems(folder, list);
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(found[0]!, expected);
};

test("a good snapshot and page list pass, extra keys are ignored, and the pages are handed on", () => {
  const folder = snapshot();
  const list = JSON.stringify({ pages: [{ name: "00-home", path: "/", wait: 2 }], viewport: "wide" });
  assert.deepEqual(preflightCheck({ project: site(folder), list }), { passed: true, problems: [], snapshot: folder, pages: [{ name: "00-home", path: "/" }] });
});

test("a project with no site settings is named", () => {
  const { site: _, ...bare } = site(snapshot());
  assert.deepEqual(problems(undefined, PAGES, bare as Project), ["the project has no site settings"]);
});

test("a missing snapshot folder is named, with the folder it looked in", () => {
  const folder = join(scratch("snapshot"), "absent");
  only(folder, PAGES, new RegExp(`snapshot folder ${folder} does not exist`));
});

test("a missing dump is named", () => only(snapshot({ dump: null }), PAGES, /no db\.sql\.gz/));
test("an empty dump is named", () => only(snapshot({ dump: "" }), PAGES, /db\.sql\.gz .* is empty/));
test("a missing files/ folder is named", () => only(snapshot({ files: null }), PAGES, /no files\/ folder/));
test("files/ being a file is named", () => only(snapshot({ files: "file" }), PAGES, /no files\/ folder/));
test("a missing page list is named and no page is found some other way", () => {
  only(snapshot(), null, /ab-screenshot\.json is missing/);
  assert.deepEqual(preflightCheck({ project: site(snapshot()), list: null }).pages, []);
});
test("a page list that is not JSON is named", () => only(snapshot(), "{pages:", /is not JSON/));
test("a page list without pages is named", () => only(snapshot(), JSON.stringify({ urls: ["/"] }), /has no "pages" list/));
test("an empty pages list is named", () => only(snapshot(), '{"pages": []}', /lists no pages/));
test("a page name with a slash is named", () => only(snapshot(), JSON.stringify({ pages: [{ name: "a/b", path: "/" }] }), /"a\/b" .* not safe/));
test("a page name starting with a dot is named", () => only(snapshot(), JSON.stringify({ pages: [{ name: ".home", path: "/" }] }), /".home" .* not safe/));
test("a page name with .. is named", () => only(snapshot(), JSON.stringify({ pages: [{ name: "a..b", path: "/" }] }), /"a..b" .* not safe/));
test("a repeated page name is named", () => {
  only(snapshot(), JSON.stringify({ pages: [{ name: "home", path: "/" }, { name: "home", path: "/x" }] }), /"home" .* more than once/);
});
test("a page with no path is named", () => only(snapshot(), JSON.stringify({ pages: [{ name: "home" }] }), /"home" .* no path/));

test("every failure is listed at once, in one result", () => {
  const list = JSON.stringify({ pages: [{ name: "a/b", path: "/" }, { name: "x", path: "/" }, { name: "x" }, { path: "/" }] });
  const result = preflightCheck({ project: site(snapshot({ dump: "", files: null })), list });
  assert.equal(result.passed, false);
  assert.deepEqual(result.pages, []);
  const expected = [/db\.sql\.gz .* is empty/, /no files\//, /"a\/b" .* not safe/, /"x" .* no path/, /"x" .* more than once/, /page 4 .* no name/];
  assert.equal(result.problems.length, expected.length, result.problems.join("\n"));
  expected.forEach((pattern, i) => assert.match(result.problems[i]!, pattern));
  // A missing folder and a missing list together.
  assert.equal(problems(join(scratch("snapshot"), "absent"), null).length, 2);
});

test("the snapshot folder defaults to XDG_DATA_HOME/conveyor-snapshots/<project id> and the table prefix to wp_", () => {
  const filled = siteOf(site(), { XDG_DATA_HOME: "/data/home" })!;
  assert.equal(filled.snapshot, "/data/home/conveyor-snapshots/shop");
  assert.equal(filled.tablePrefix, "wp_");
  assert.match(siteOf(site(), {})!.snapshot, /\.local\/share\/conveyor-snapshots\/shop$/);
  assert.equal(siteOf({ ...site("/snap"), site: { cms: "wordpress", docroot: "web", tablePrefix: "shop_", snapshot: "/snap" } })!.tablePrefix, "shop_");
});

test("a Drupal site's table prefix defaults to none (CNV-140)", () => {
  assert.equal(siteOf({ ...site(), site: { cms: "drupal", docroot: "web" } }, {})!.tablePrefix, "");
  assert.equal(siteOf({ ...site(), site: { cms: "drupal", docroot: "web", tablePrefix: "d_" } }, {})!.tablePrefix, "d_");
});

// The engine, git and the workflow are real. The page list committed here is made-up test data.
async function siteRun(folder: string, list: string) {
  const box = sandbox();
  const path = join(box.factory, "factory/projects/greeter.ts");
  write(box.factory, {
    "factory/projects/greeter.ts": readFileSync(path, "utf8")
      .replace('labels: { documentation: "docs-change" },', `labels: { documentation: "docs-change", site: "site-check" },\n  site: { cms: "wordpress", docroot: ".", snapshot: ${JSON.stringify(folder)} },`),
    "factory/workflows/site-check.ts": `import { command, preflight, workflow } from "@conveyor/kernel";
export default workflow("site-check", {
  title: "Site check",
  steps: { preflight: preflight(), after: command("touch after-ran", { timeout: "1m" }) },
  flow: ["preflight", "after"],
});
`,
  });
  commitAll(box.factory, "feat: a site project");
  const greeter = join(box.base, "greeter");
  write(greeter, { ".claude/ab-screenshot.json": list });
  commitAll(greeter, "chore: add the page list");
  const { engine, store, create } = library(box);
  const runId = await create("greeter", { id: "GR-130", labels: ["site"] });
  const state = await engine.drive(runId);
  const steps = finals(await store.events(runId)).map((e) => e.step);
  const { reason } = (await store.run(runId))!;
  await store.close();
  return { state, steps, reason };
}

test("a site run whose snapshot and pages are missing ends needs_person, names every problem, and runs nothing later", async () => {
  const folder = snapshot({ dump: null });
  const { state, steps, reason } = await siteRun(folder, '{"pages": []}');
  assert.equal(state, "needs_person");
  assert.deepEqual(steps, ["preflight"]);
  assert.match(reason!, /^stopped at "preflight": /);
  assert.match(reason!, new RegExp(`no db\\.sql\\.gz in ${folder}`));
  assert.match(reason!, /ab-screenshot\.json lists no pages/);
});

test("a site run with everything in place goes on past the check", async () => {
  const { state, steps } = await siteRun(snapshot(), PAGES);
  assert.equal(state, "delivered");
  assert.deepEqual(steps, ["preflight", "after"]);
});
