// Intent: FOUN-48 piece 3, joined: Seymour's commits 89c2409 and 87560ba (the Updated date field) go through the real
// engine, real Docker, Seymour's own browser settings from factory/projects/seymour.ts and the real GitHub client, with
// only GitHub and the model played and nothing posted live. They give a matching pair of the article editor in the pull
// request text, linked by commit on a branch that shares no history with the code; a delivery tried again pushes nothing
// twice; replay calls no model; no container but a run's egress proxy stands on a network that is not internal.
// Both commits come from before Seymour's default seeder gave the same content every time, so the same fixed seeder is
// put on both: what the pair shows is then the field alone. Skipped where Seymour's clone is not on this computer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPng, decode, replay } from "@conveyor/kernel";
import { GitHubForge } from "@conveyor/trackers";
import { commitAll, git, write } from "../../trackers/test/support.ts";
import { internetless, keep, nothingLeft, through, timeout } from "./joined-support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const SEYMOUR = process.env.SEYMOUR_REPOSITORY ?? join(homedir(), ".config/infinitary/fleet/seymour");
const BASE = "89c2409";
const HEAD = "87560ba";
const present = existsSync(SEYMOUR) && (() => { try { git(SEYMOUR, "cat-file", "-e", `${HEAD}^{commit}`); return true; } catch { return false; } })();

/** The fixed seeder those two commits lack: the test account, and one published article with fixed text and dates. */
const SEEDER = `use laravel::db::seeder;
use laravel::model::create;
use laravel::time::Timestamp;

use crate::models::{Article, Status, User};
use crate::support::RichText;

#[seeder(default, without_events)]
pub async fn database() -> laravel::Result<()> {
    let day: Timestamp = "2026-09-14T09:00:00Z".parse()?;
    create!(User::factory() {
        name: "Test User",
        email: "test@example.com",
        email_verified_at: day,
        created_at: day,
        updated_at: day,
    })
    .await?;
    create!(Article {
        title: "Notes from a slow week",
        slug: "notes-from-a-slow-week",
        body: RichText::paragraph("Nothing much happened, and that was the point."),
        status: Status::Published,
        published_at: day,
        created_at: day,
        updated_at: day,
    })
    .await?;
    Ok(())
}
`;

test("Seymour's Updated date commits give the article editor pair on a played GitHub, with the pictures on a branch of their own", { skip: !present && "Seymour's clone is not here", timeout }, async () => {
  const seymour = (await import("../../../factory/projects/seymour.ts")).default as unknown as { browser: { [k: string]: unknown } };
  const changed = git(SEYMOUR, "diff", "--name-status", BASE, HEAD).split("\n").map((l) => l.split("\t") as [string, string]).filter(([, p]) => !p.startsWith("docs/") && !p.startsWith("tests/"));
  const files = Object.fromEntries(changed.map(([status, path]) => [path, status === "D" ? null : execFileSync("git", ["show", `${HEAD}:${path}`], { cwd: SEYMOUR, encoding: "utf8", maxBuffer: 64 << 20 })]));
  const { t, engineRun, row, networks } = await through({
    host: "github", environment: "seymour", settings: `browser: ${JSON.stringify(seymour.browser)},`, cache: process.env.JOURNEY_CACHE,
    repository: () => {
      const dir = scratch("joined-seymour");
      git(tmpdir(), "clone", "--quiet", "--no-hardlinks", SEYMOUR, dir);
      git(dir, "checkout", "--quiet", "-B", "main", BASE);
      // Both commits also pin the Node of their day, and npm refuses any other than the image's.
      const node = /^FROM node:(\d+\.\d+\.\d+)/m.exec(readFileSync(new URL("../../../factory/environments/seymour.Dockerfile", import.meta.url), "utf8"))?.[1];
      assert.ok(node, "the image names its Node");
      const manifest = readFileSync(join(dir, "package.json"), "utf8").replace(/("name": "node",\s*"version": ")[^"]+/, `$1${node}`);
      write(dir, { "database/seeders/mod.rs": SEEDER, "package.json": manifest });
      commitAll(dir, "chore: fixed demo content");
      return dir;
    },
    play: {
      points: ["An editor sees an Updated date on the article editor"],
      // What the checker would write: the editor shows an Updated field. It is run, as written, in the real browser on the old and the new app.
      checks: [{ name: "editor-shows-updated", point: 1, already: false, source: `import { test, expect } from "@playwright/test";\ntest("editor-shows-updated", async ({ page }) => {\n  await page.goto("/admin/articles/1/edit");\n  await expect(page.getByText("Updated", { exact: true })).toBeVisible({ timeout: 10000 });\n});\n` }],
      pages: [{ address: "/admin/articles/1/edit", name: "article-editor", signIn: true }],
      planFiles: Object.keys(files), alsoWrites: [{ ...files, "database/seeders/mod.rs": SEEDER }],
    },
  });
  const body: string = t.hosted.pulls[0]?.body ?? "";
  keep("seymour-pull-request.md", body);
  assert.equal(row.state, "delivered", row.reason ?? "");

  // The pair, as the pull request links it: by commit, on the pictures branch.
  const shown = [...body.matchAll(/!\[(Before|After)\]\((http[^)]+)\)/g)].map((m) => ({ side: m[1]!, url: m[2]! }));
  assert.deepEqual(shown.map((s) => s.side), ["Before", "After", "Before", "After"], "a pair at 1280 and a pair at 390 px");
  assert.match(body, /- Ticket points: 1 of 1 met \(1 by this change\)\./, "the check ran on the real old and new app");
  assert.doesNotMatch(body, /outside service/, "a font host that cannot be reached is no offline state");
  assert.match(body, /<details open><summary>Desktop, 1280 px wide<\/summary>/);
  const sizes: { side: string; width: number; height: number }[] = [];
  for (const { side, url } of shown) {
    const [, commit, path] = /\/blob\/([0-9a-f]{40})\/(pictures\/[0-9a-f]{32}\.png)\?raw=true$/.exec(url) ?? assert.fail(`not a link by commit: ${url}`);
    const png = t.hosted.raw(`${commit}:${path}`);
    keep(`seymour-${side.toLowerCase()}-${sizes.length}.png`, png);
    assert.equal(checkPng(png).ok, true);
    const raster = decode(png)!;
    sizes.push({ side, width: raster.width, height: raster.height });
  }
  // Matching: before and after of one view are cropped to the same rows, so they have the same size.
  assert.deepEqual([sizes[0]!.width, sizes[0]!.height], [sizes[1]!.width, sizes[1]!.height]);
  assert.deepEqual([sizes[2]!.width, sizes[2]!.height], [sizes[3]!.width, sizes[3]!.height]);
  assert.notEqual(shown[0]!.url, shown[1]!.url, "the new field shows");

  const tip = t.hosted.git("rev-parse", "refs/heads/conveyor-evidence");
  assert.throws(() => t.hosted.git("merge-base", "refs/heads/main", tip), "the pictures share no history with the code");
  assert.equal(t.hosted.git("rev-list", "--max-parents=0", "--count", tip), "1");
  assert.ok(t.hosted.dataCommits.every((c: { message: string }) => c.message.includes("[skip ci]")));
  internetless(networks);

  // A delivery tried again, and replay, push and call nothing.
  const commits = t.hosted.dataCommits.length;
  const writes = t.hosted.writes.length;
  const forge = new GitHubForge(t.hosted.options);
  for (const path of t.hosted.git("ls-tree", "-r", "--name-only", tip).split("\n")) await forge.upload({ name: "again.png", bytes: t.hosted.raw(`${tip}:${path}`) });
  assert.equal(t.hosted.dataCommits.length, commits, "a picture was pushed twice");
  const calls = t.model.calls.length;
  assert.deepEqual((await replay(engineRun.engine, row.runId)).difference, null);
  assert.equal(t.model.calls.length, calls, "replay called the model");
  assert.equal(t.hosted.writes.length, writes, "something was written again");
  assert.equal(t.hosted.pulls.length, 1);
  await nothingLeft(row.runId);
});
