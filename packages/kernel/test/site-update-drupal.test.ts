// Intent: CNV-140 - the site-update step on a Composer-managed Drupal site: core, modules and themes within constraints,
// the same-major security raise, drush updatedb, a config export that keeps only what the updates changed, a cache
// rebuild, and a pending check that counts database updates not run.
// Every drush and Composer output below is MADE UP by hand to the documented formats; none was captured from a real
// site. A real Drupal retainer site still has to confirm them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyUpdates, checkUpdates, recheckUpdates, type SiteUpdateResult } from "@conveyor/kernel";

type Answer = { exitCode: number; output: string } | string;

/** A run function that answers by command, from made-up outputs, and records what was asked. */
function fake(answers: [RegExp, Answer | Answer[]][]) {
  const commands: string[] = [];
  const seen = new Map<RegExp, number>();
  const run = async (command: string) => {
    commands.push(command);
    for (const [pattern, answer] of answers) {
      if (!pattern.test(command)) continue;
      const n = seen.get(pattern) ?? 0;
      seen.set(pattern, n + 1);
      const a = Array.isArray(answer) ? answer[Math.min(n, answer.length - 1)]! : answer;
      return typeof a === "string" ? { exitCode: 0, output: a } : a;
    }
    return { exitCode: 0, output: "" };
  };
  return { run, commands };
}

const lock = (packages: [string, string, string][]) => JSON.stringify({ packages: packages.map(([name, version, type]) => ({ name, version, type })) });
const BEFORE = lock([
  ["drupal/core", "10.3.1", "drupal-core"], ["drupal/core-recommended", "10.3.1", "metapackage"],
  ["drupal/pathauto", "1.12.0", "drupal-module"], ["drupal/gin", "3.0.0", "drupal-theme"], ["symfony/console", "6.4.1", "library"],
  ["drupal/core_event_dispatcher", "4.0.0", "drupal-module"],
]);
const AFTER = lock([
  ["drupal/core", "10.3.6", "drupal-core"], ["drupal/core-recommended", "10.3.6", "metapackage"],
  ["drupal/pathauto", "1.13.0", "drupal-module"], ["drupal/gin", "3.1.0", "drupal-theme"], ["symfony/console", "6.4.1", "library"],
  ["drupal/core_event_dispatcher", "4.1.0", "drupal-module"],
]);
const h = (c: string) => c.repeat(40);
const sums = (files: [string, string][]) => files.map(([file, hash]) => `${hash}  config/sync/${file}`).join("\n");

/** The made-up answers of a Drupal site with a config directory at config/sync; `over` comes first. */
const site = (over: [RegExp, Answer | Answer[]][] = []): [RegExp, Answer | Answer[]][] => [
  ...over,
  [/^cat -- 'composer\.lock'$/, [BEFORE, AFTER]],
  [/^cat -- 'composer\.json'$/, "{}"],
  [/drush php:eval/, "/repo/config/sync"],
  [/^pwd$/, "/repo"],
  [/^cat -- '\.git\/conveyor-config-before'$/, sums([["system.site.yml", h("a")]])],
  [/sha1sum \{\} \+ \| sort$/, sums([["system.site.yml", h("a")], ["pathauto.settings.yml", h("b")]])],
  [/^git ls-files -- /, "config/sync/system.site.yml\n"],
  [/composer audit/, JSON.stringify({ advisories: [] })],
  [/composer outdated/, JSON.stringify({ installed: [] })],
  [/drush updatedb:status/, { exitCode: 0, output: " [success] No database updates required." }],
];
const at = (commands: string[], pattern: RegExp) => commands.findIndex((c) => pattern.test(c));

test("a clean Drupal update: composer update for core, modules and themes, then updatedb, config export and cache rebuild", async () => {
  const { run, commands } = fake(site());
  const { result } = await applyUpdates({ run, docroot: "web", cms: "drupal" });
  const update = commands.find((c) => /^composer update .* -W --no-interaction$/.test(c))!;
  for (const name of ["drupal/core", "drupal/core-recommended", "drupal/pathauto", "drupal/gin"]) assert.ok(update.includes(`'${name}'`), name);
  assert.ok(!update.includes("symfony/console"), "a library is only updated as a dependency");
  assert.deepEqual(result.updated.map((u) => [u.name, u.kind, u.to]).sort(), [
    ["drupal/core", "core", "10.3.6"], ["drupal/core-recommended", "core", "10.3.6"], ["drupal/core_event_dispatcher", "module", "4.1.0"], ["drupal/gin", "theme", "3.1.0"], ["drupal/pathauto", "module", "1.13.0"],
  ]);
  assert.deepEqual(result.databaseUpgrades.map((d) => [d.name, d.ok]), [["drupal", true]]);
  const firstExport = at(commands, /drush config:export -y$/);
  const order = [firstExport, at(commands, /^composer update .* -W --no-interaction$/), at(commands, /drush updatedb -y$/),
    commands.findLastIndex((c) => /drush config:export -y$/.test(c)), at(commands, /drush cache:rebuild$/)];
  assert.deepEqual([...order].sort((a, b) => a - b), order, `in order: ${order}`);
  assert.ok(order.every((i) => i >= 0) && order[3]! > firstExport, "configuration is exported before and after");
  assert.ok(commands.includes("cd 'web' && drush updatedb -y"));
  assert.ok(!commands.some((c) => /\bwp /.test(c)), "no wp-cli on a Drupal site");
  assert.deepEqual(result.pending, []);
  assert.deepEqual(result.skippedThemes, []);
  assert.equal(result.repairable, false);
});

test("the config export keeps only the files the updates changed, added or removed; drift goes back", async () => {
  const before = sums([["system.site.yml", h("1")], ["views.view.x.yml", h("2")], ["pathauto.settings.yml", h("3")], ["drift.yml", h("4")], ["removed.yml", h("7")]]);
  const after = sums([["system.site.yml", h("1")], ["views.view.x.yml", h("5")], ["pathauto.settings.yml", h("3")], ["drift.yml", h("4")], ["new.yml", h("6")]]);
  const tracked = ["system.site.yml", "views.view.x.yml", "pathauto.settings.yml", "gone.yml"].map((f) => `config/sync/${f}`).join("\n");
  const { run, commands } = fake(site([
    [/^cat -- '\.git\/conveyor-config-before'$/, before], [/sha1sum \{\} \+ \| sort$/, after], [/^git ls-files -- 'config\/sync'$/, tracked],
  ]));
  const { result } = await applyUpdates({ run, docroot: "web", cms: "drupal" });
  assert.ok(commands.includes("find 'config/sync' -type f -exec sha1sum {} + | sort > .git/conveyor-config-before"), "the first export is set aside");
  assert.deepEqual(result.configChanges, ["config/sync/new.yml", "config/sync/removed.yml", "config/sync/views.view.x.yml"]);
  assert.ok(commands.includes("git checkout HEAD -- 'config/sync/system.site.yml' 'config/sync/pathauto.settings.yml' 'config/sync/gone.yml'"));
  assert.ok(commands.includes("rm -f -- 'config/sync/drift.yml'"));
});

test("a site with no config directory skips the export", async () => {
  const { run, commands } = fake(site([[/drush php:eval/, ""]]));
  const { result } = await applyUpdates({ run, docroot: ".", cms: "drupal" });
  assert.ok(!commands.some((c) => c.includes("config:export") || c.includes("sha1sum")));
  assert.deepEqual(result.configChanges, []);
  assert.ok(commands.includes("cd '.' && drush cache:rebuild"));
});

test("a newer version outside the constraints is reported only, and the constraint is kept", async () => {
  const outdated = { installed: [{ name: "drupal/gin", version: "3.1.0", latest: "4.0.0", "latest-status": "update-possible" }] };
  const { run, commands } = fake(site([[/composer outdated/, JSON.stringify(outdated)]]));
  const { result } = await applyUpdates({ run, docroot: "web", cms: "drupal" });
  assert.deepEqual(result.availableNotApplied, [{ name: "drupal/gin", version: "3.1.0", latest: "4.0.0" }]);
  assert.deepEqual(result.pending, []);
  assert.ok(!commands.some((c) => c.startsWith("composer require")), "no constraint is changed");
});

test("a security advisory raises the constraint within the same major; one fixed only in a new major stays pending", async () => {
  const installed = lock([["drupal/core", "10.3.6", "drupal-core"], ["drupal/pathauto", "1.12.0", "drupal-module"], ["drupal/token", "1.15.0", "drupal-module"]]);
  const advisories = JSON.stringify({ advisories: { "drupal/pathauto": [{ advisoryId: "SA-CONTRIB-made-up" }], "drupal/token": [{ advisoryId: "SA-CONTRIB-made-up-2" }] } });
  const { run, commands } = fake(site([
    [/^cat -- 'composer\.lock'$/, [installed, installed, installed]],
    [/composer audit/, [advisories, JSON.stringify({ advisories: { "drupal/token": [{}] } })]],
    [/composer show 'drupal\/pathauto'/, JSON.stringify({ versions: ["2.0.0", "1.13.0", "1.12.1", "1.12.0"] })],
    [/composer show 'drupal\/token'/, JSON.stringify({ versions: ["2.0.0", "1.15.0"] })],
  ]));
  const { result } = await applyUpdates({ run, docroot: "web", cms: "drupal" });
  assert.ok(commands.includes("composer require 'drupal/pathauto:^1.13.0' -W --no-interaction"));
  assert.ok(!commands.some((c) => c.includes("composer require 'drupal/token")), "no raise to a new major");
  assert.deepEqual(result.raised, [{ name: "drupal/pathauto", from: "1.12.0", to: "1.13.0" }]);
  assert.deepEqual(result.pending.map((p) => [p.name, p.kind, p.reason]), [["drupal/token", "module", "security fix needs a new major"]]);
});

test("a core security raise also raises drupal/core-recommended, which pins core", async () => {
  const installed = lock([["drupal/core", "10.3.6", "drupal-core"], ["drupal/core-recommended", "10.3.6", "metapackage"], ["drupal/core_views_facets", "10.3.6", "drupal-module"]]);
  const { run, commands } = fake(site([
    [/^cat -- 'composer\.lock'$/, [installed, installed, installed]],
    [/composer audit/, [JSON.stringify({ advisories: { "drupal/core": [{}] } }), JSON.stringify({ advisories: [] })]],
    [/composer show 'drupal\/core'/, JSON.stringify({ versions: ["11.0.0", "10.4.1", "10.3.6"] })],
  ]));
  const { result } = await applyUpdates({ run, docroot: "web", cms: "drupal" });
  assert.ok(commands.includes("composer require 'drupal/core:^10.4.1' 'drupal/core-recommended:^10.4.1' -W --no-interaction"));
  assert.deepEqual(result.raised, [{ name: "drupal/core", from: "10.3.6", to: "10.4.1" }]);
});

test("a patch that no longer applies makes the update repairable, with Composer's output", async () => {
  const output = "  - Applying patches for drupal/pathauto\n    https://www.drupal.org/files/issues/made-up.patch (Fix tokens)\n   Could not apply patch! Skipping. The error was: Cannot apply patch https://www.drupal.org/files/issues/made-up.patch";
  const { run } = fake(site([[/^composer update .* -W --no-interaction$/, { exitCode: 1, output }]]));
  const { result } = await applyUpdates({ run, docroot: "web", cms: "drupal" });
  assert.equal(result.repairable, true);
  assert.equal(result.failed[0]!.name, "composer update");
  assert.match(result.failed[0]!.output, /Cannot apply patch/);
});

test("a database update not run is pending, and the check names the CMS", async () => {
  const status = JSON.stringify([{ module: "system", update_id: "10301", type: "hook_update_n", description: "Made up." }]);
  const { run, commands } = fake(site([[/drush updatedb:status/, status]]));
  const { result } = await checkUpdates({ run, docroot: "web", cms: "drupal" });
  assert.equal(result.cms, "drupal");
  assert.equal(result.nothing, false);
  assert.deepEqual(result.offered.map((p) => [p.name, p.kind, p.reason]), [["database", "core", "database update not run"]]);
  assert.ok(commands.includes("composer install --no-interaction"));
  const clean = await checkUpdates({ run: fake(site([[/^cat -- 'composer\.lock'$/, AFTER]])).run, docroot: "web", cms: "drupal" });
  assert.equal(clean.result.nothing, true);
  assert.equal(clean.result.cms, "drupal");
});

test("a Drupal site not managed by Composer is refused", async () => {
  await assert.rejects(applyUpdates({ run: fake([[/^test -f composer\.json$/, { exitCode: 1, output: "" }]]).run, docroot: ".", cms: "drupal" }), /not managed by Composer/);
  await assert.rejects(checkUpdates({ run: fake([[/^cat -- 'composer\.lock'$/, lock([["drupal/pathauto", "1.12.0", "drupal-module"]])]]).run, docroot: ".", cms: "drupal" }), /not managed by Composer/);
});

test("the Drupal recheck runs updatedb, filters the config again, and keeps a hand edit of contrib code pending", async () => {
  const earlier: SiteUpdateResult = { updated: [], raised: [], databaseUpgrades: [], failed: [{ name: "composer update", output: "" }], pending: [], availableNotApplied: [], unchecked: [], skippedThemes: [], repairable: true };
  const { run, commands } = fake(site([
    [/^cat -- 'composer\.lock'$/, AFTER], [/^git show /, BEFORE], [/^git diff --name-only/, "web/modules/contrib/pathauto/src/X.php\ncomposer.json\n"],
  ]));
  const { result } = await recheckUpdates({ run, docroot: "web", cms: "drupal", earlier, base: "base", before: "update", repairs: [] });
  assert.ok(commands.includes("cd 'web' && drush updatedb -y") && commands.includes("cd 'web' && drush cache:rebuild"));
  assert.deepEqual(result.databaseUpgrades.map((d) => d.name), ["drupal"]);
  assert.deepEqual(result.configChanges, ["config/sync/pathauto.settings.yml"]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.pending.map((p) => [p.name, p.kind]), [["web/modules/contrib/pathauto/src/X.php", "module"]]);
});
