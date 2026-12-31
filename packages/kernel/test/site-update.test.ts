// Intent: CNV-135 - the site-update step applies every update the rules allow, records failures and goes on, skips
// themes, keeps Composer constraints except a same-major security raise, and checks pending updates again on its own.
// Every wp-cli, Composer and WordPress output below is made up by hand to the documented formats; none was captured
// from a real site. `npm run test:sandbox` with a real site still has to confirm them.
// CNV-139 - the recheck after a repair (Composer's conflict text below is made up too).
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyUpdates, cleanUrls, managedByComposer, recheckUpdates, type SiteUpdateResult } from "@conveyor/kernel";

type Answer = { exitCode: number; output: string } | string;
interface Fake {
  states: object[];
  files?: { [path: string]: string | string[] };
  answers?: [RegExp, Answer | Answer[]][];
}

/** A run function that answers by command, from made-up outputs, and records what was asked. */
function fake({ states, files = {}, answers = [] }: Fake) {
  const commands: string[] = [];
  const seen = new Map<unknown, number>();
  const next = <T>(key: unknown, list: T | T[]): T => {
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return Array.isArray(list) ? list[Math.min(n, list.length - 1)]! : list;
  };
  const run = async (command: string) => {
    commands.push(command);
    const ok = (output: string) => ({ exitCode: 0, output });
    if (command.includes("wp eval")) return ok(JSON.stringify(next("state", states)));
    if (command === "test -f composer.json") return { exitCode: "composer.json" in files ? 0 : 1, output: "" };
    const cat = /^cat -- '(.+)'$/.exec(command);
    if (cat) return cat[1]! in files ? ok(next(cat[1], files[cat[1]!]!)) : { exitCode: 1, output: "" };
    for (const [pattern, answer] of answers) {
      if (pattern.test(command)) {
        const a = next(pattern, answer);
        return typeof a === "string" ? ok(a) : a;
      }
    }
    return ok("");
  };
  return { run, commands };
}

const plugin = (slug: string, version: string, offer: string | null = null, rest: object = {}) =>
  ({ slug, version, offer, downloadable: offer !== null, checked: true, ...rest });
const core = (version: string, offer: string | null = null, downloadable = offer !== null) => ({ version, offer, downloadable });
const lock = (packages: [string, string, string?][]) =>
  JSON.stringify({ packages: packages.map(([name, version, type]) => ({ name, version, ...(type && { type }) })) }, null, 4);
const COMPOSER_JSON = JSON.stringify({ require: {}, extra: { "installer-paths": { "web/app/plugins/{$name}/": ["type:wordpress-plugin"] } } });

test("everything offered is updated: core and plugins by wp-cli, Composer packages within constraints, and the database", async () => {
  const { run, commands } = fake({
    states: [
      { core: core("6.4.2", "6.5.0"), plugins: [plugin("akismet", "5.0", "6.0"), plugin("seo", "1.0", "1.1"), plugin("forms", "2.0")], themes: [] },
      { core: core("6.5.0"), plugins: [plugin("akismet", "6.0"), plugin("seo", "1.1"), plugin("forms", "2.0")], themes: [] },
    ],
    files: {
      "composer.json": COMPOSER_JSON,
      "composer.lock": [lock([["wpackagist-plugin/forms", "2.0", "wordpress-plugin"]]), lock([["wpackagist-plugin/forms", "2.1", "wordpress-plugin"]])],
    },
    answers: [[/composer audit/, '{"advisories": []}'], [/composer outdated/, '{"installed": []}']],
  });
  const { result } = await applyUpdates({ run, docroot: "web" });
  assert.deepEqual(result.updated, [
    { name: "wordpress", kind: "core", from: "6.4.2", to: "6.5.0", via: "wp" },
    { name: "akismet", kind: "plugin", from: "5.0", to: "6.0", via: "wp" },
    { name: "seo", kind: "plugin", from: "1.0", to: "1.1", via: "wp" },
    { name: "wpackagist-plugin/forms", kind: "plugin", from: "2.0", to: "2.1", via: "composer" },
  ]);
  assert.deepEqual(result.databaseUpgrades.map((d) => [d.name, d.ok]), [["wordpress", true]]);
  assert.deepEqual([result.pending, result.failed, result.unchecked, result.availableNotApplied], [[], [], [], []]);
  assert.ok(commands.includes("composer install --no-interaction"), "installed with plugins and scripts on");
  assert.ok(commands.some((c) => c.endsWith("wp plugin update 'akismet'")), "a major update is applied too");
  assert.ok(!commands.some((c) => c.includes("plugin update 'forms'")), "a Composer-managed plugin is left to Composer");
  assert.ok(commands.includes("composer update 'wpackagist-plugin/forms' -W --no-interaction"));
  assert.ok(commands.some((c) => c.includes("wp language plugin update --all")), "translations are updated");
});

test("a failed download is recorded with its output, later plugins still update, and an offer that cannot be downloaded is pending", async () => {
  const states = [
    { core: core("6.5.0"), plugins: [plugin("premium", "3.0", "3.2", { downloadable: false }), plugin("broken", "1.0", "1.1"), plugin("later", "1.0", "1.2")], themes: [] },
    { core: core("6.5.0"), plugins: [plugin("premium", "3.0", "3.2", { downloadable: false }), plugin("broken", "1.0", "1.1"), plugin("later", "1.2")], themes: [] },
  ];
  const { run, commands } = fake({ states, answers: [[/plugin update 'broken'/, { exitCode: 1, output: "Error: Download failed. Not Found" }]] });
  const { result } = await applyUpdates({ run, docroot: "." });
  assert.deepEqual(result.failed, [{ name: "broken", output: "Error: Download failed. Not Found" }]);
  assert.deepEqual(result.updated.map((u) => u.name), ["later"]);
  assert.ok(!commands.some((c) => c.includes("plugin update 'premium'")), "nothing to download is not tried");
  assert.deepEqual(result.pending, [
    { name: "premium", kind: "plugin", version: "3.0", offered: "3.2", reason: "cannot be downloaded" },
    { name: "broken", kind: "plugin", version: "1.0", offered: "1.1", reason: "still offered after the update" },
  ]);
});

test("a theme update is skipped, not run and not pending; a plugin from elsewhere that reports nothing could not be checked", async () => {
  const state = { core: core("6.5.0"), plugins: [plugin("private", "1.0", null, { checked: false })], themes: [{ slug: "twentytwentyfour", offer: "1.2" }] };
  const { run, commands } = fake({ states: [state] });
  const { result } = await applyUpdates({ run, docroot: "." });
  assert.deepEqual(result.skippedThemes, ["twentytwentyfour"]);
  assert.ok(!commands.some((c) => c.includes("wp theme")));
  assert.deepEqual([result.pending, result.failed, result.unchecked], [[], [], ["private"]]);
});

test("a constraint is kept: a newer version outside it is available, not applied, and not pending", async () => {
  const { run, commands } = fake({
    states: [{ core: core("6.5.0"), plugins: [plugin("forms", "2.4")], themes: [] }],
    files: { "composer.json": COMPOSER_JSON, "composer.lock": lock([["wpackagist-plugin/forms", "2.4", "wordpress-plugin"]]) },
    answers: [
      [/composer audit/, '{"advisories": {}}'],
      [/composer outdated/, JSON.stringify({ installed: [{ name: "wpackagist-plugin/forms", version: "2.4", latest: "3.0", "latest-status": "update-possible" }] })],
    ],
  });
  const { result } = await applyUpdates({ run, docroot: "web" });
  assert.deepEqual(result.availableNotApplied, [{ name: "wpackagist-plugin/forms", version: "2.4", latest: "3.0" }]);
  assert.deepEqual([result.pending, result.updated, result.raised], [[], [], []]);
  assert.ok(!commands.some((c) => c.startsWith("composer require")));
});

test("an exact constraint with a semver-safe newer version is listed as available, not applied", async () => {
  // composer outdated output below is made up and still needs a real capture
  const { run } = fake({
    states: [{ core: core("6.5.0"), plugins: [plugin("forms", "2.4.0")], themes: [] }],
    files: { "composer.json": COMPOSER_JSON, "composer.lock": lock([["wpackagist-plugin/forms", "2.4.0", "wordpress-plugin"]]) },
    answers: [
      [/composer audit/, '{"advisories": {}}'],
      [/composer outdated/, JSON.stringify({ installed: [{ name: "wpackagist-plugin/forms", version: "2.4.0", latest: "2.5.0", "latest-status": "semver-safe-update" }] })],
    ],
  });
  const { result } = await applyUpdates({ run, docroot: "web" });
  assert.deepEqual(result.availableNotApplied, [{ name: "wpackagist-plugin/forms", version: "2.4.0", latest: "2.5.0" }]);
  assert.deepEqual(result.pending, []);
});

const security = (versions: string[], stillAdvised: boolean) => fake({
  states: [{ core: core("6.5.0"), plugins: [plugin("shop", "2.8.0")], themes: [] }],
  files: {
    "composer.json": COMPOSER_JSON,
    "composer.lock": [
      lock([["wpackagist-plugin/shop", "2.8.0", "wordpress-plugin"]]), lock([["wpackagist-plugin/shop", "2.8.0", "wordpress-plugin"]]),
      lock([["wpackagist-plugin/shop", stillAdvised ? "2.8.0" : "2.9.1", "wordpress-plugin"]]),
    ],
  },
  answers: [
    [/composer audit/, ['{"advisories": {"wpackagist-plugin/shop": [{"cve": "CVE-0000-0000"}]}}', stillAdvised ? '{"advisories": {"wpackagist-plugin/shop": [{}]}}' : '{"advisories": []}']],
    [/composer show/, JSON.stringify({ name: "wpackagist-plugin/shop", versions })],
    [/composer outdated/, '{"installed": []}'],
  ],
});

test("a security fix raises the constraint within the major version", async () => {
  const { run, commands } = security(["3.0.0", "2.9.1", "2.9.1-beta1", "2.9.0", "2.8.0"], false);
  const { result } = await applyUpdates({ run, docroot: "web" });
  assert.ok(commands.includes("composer require 'wpackagist-plugin/shop:^2.9.1' -W --no-interaction"));
  assert.deepEqual(result.raised, [{ name: "wpackagist-plugin/shop", from: "2.8.0", to: "2.9.1" }]);
  assert.deepEqual(result.updated, [{ name: "wpackagist-plugin/shop", kind: "plugin", from: "2.8.0", to: "2.9.1", via: "composer" }]);
  assert.deepEqual(result.pending, []);
});

test("a security fix that needs a new major stays pending", async () => {
  const { run, commands } = security(["3.0.0", "2.8.0"], true);
  const { result } = await applyUpdates({ run, docroot: "web" });
  assert.ok(!commands.some((c) => c.startsWith("composer require")));
  assert.deepEqual(result.raised, []);
  assert.deepEqual(result.pending, [{ name: "wpackagist-plugin/shop", kind: "plugin", version: "2.8.0", offered: null, reason: "security fix needs a new major" }]);
});

test("a folder is Composer-managed when a locked package installs it, by installer-paths or the default path", () => {
  const json = JSON.stringify({ extra: { "installer-paths": { "web/app/plugins/{$name}/": ["type:wordpress-plugin"], "web/app/plugins/custom-name/": ["acme/odd"], "web/wp": ["type:wordpress-core"] } } });
  const locked = lock([["roots/wordpress", "6.5.0", "wordpress-core"], ["wpackagist-plugin/seo", "1.0", "wordpress-plugin"], ["acme/odd", "1.0", "library"], ["psr/log", "3.0", "library"]]);
  const managed = managedByComposer(json, locked);
  assert.deepEqual(managed.core, ["roots/wordpress"]);
  assert.deepEqual([...managed.plugins], [["seo", "wpackagist-plugin/seo"], ["custom-name", "acme/odd"]]);
  assert.deepEqual([...managedByComposer("{}", lock([["wpackagist-plugin/seo", "1.0", "wordpress-plugin"]])).plugins], [["seo", "wpackagist-plugin/seo"]]);
});

test("a license key in a URL's query or user:password@ is kept nowhere in the log or result, and composer.lock is still read whole", async () => {
  const url = "https://buyer:s3cretpw@updates.example.test/pkg.zip?license_key=KEY-123";
  const { run } = fake({
    states: [
      { core: core("6.5.0"), plugins: [plugin("premium", "1.0", "1.1"), plugin("shop", "2.8.0")], themes: [] },
      { core: core("6.5.0"), plugins: [plugin("premium", "1.0", "1.1"), plugin("shop", "2.8.1")], themes: [] },
    ],
    files: {
      "composer.json": COMPOSER_JSON,
      "composer.lock": [
        JSON.stringify({ packages: [{ name: "wpackagist-plugin/shop", version: "2.8.0", type: "wordpress-plugin", dist: { url } }] }),
        JSON.stringify({ packages: [{ name: "wpackagist-plugin/shop", version: "2.8.1", type: "wordpress-plugin", dist: { url } }] }),
      ],
    },
    answers: [
      [/plugin update 'premium'/, { exitCode: 1, output: `Downloading update from ${url}...\nError: 403 at "${url}"` }],
      [/composer install|composer update 'wpackagist/, `  - Downloading wpackagist-plugin/shop (2.8.1) from ${url.replaceAll("/", "\\/")}\n${url}`],
      [/core update-db/, { exitCode: 1, output: `Error: could not reach ${url}` }],
      [/composer audit/, '{"advisories": []}'], [/composer outdated/, '{"installed": []}'],
    ],
  });
  const { result, log } = await applyUpdates({ run, docroot: "." });
  const everything = JSON.stringify(result) + log;
  for (const secret of ["KEY-123", "s3cretpw", "license_key", "buyer"]) assert.ok(!everything.includes(secret), `${secret} is kept`);
  assert.match(result.failed[0]!.output, /https:\/\/updates\.example\.test\/pkg\.zip/);
  assert.match(result.databaseUpgrades[0]!.output, /https:\/\/updates\.example\.test\/pkg\.zip$/);
  assert.deepEqual(result.updated, [{ name: "wpackagist-plugin/shop", kind: "plugin", from: "2.8.0", to: "2.8.1", via: "composer" }]);
});

test("cleanUrls keeps a JSON string's closing quote and leaves a URL's path alone", () => {
  assert.equal(cleanUrls('{"url": "https://u:p@x.test/a/KEY?k=v&x=1"}'), '{"url": "https://x.test/a/KEY"}');
  assert.equal(cleanUrls("see (https://x.test/?k=v) or ftp://x.test?a. Done?"), "see (https://x.test/) or ftp://x.test Done?");
});

const FORMS = (version: string) => lock([["wpackagist-plugin/forms", version, "wordpress-plugin"]]);
const EARLIER: SiteUpdateResult = {
  updated: [{ name: "seo", kind: "plugin", from: "1.0", to: "1.1", via: "wp" }], raised: [], databaseUpgrades: [],
  failed: [{ name: "composer update", output: "conflict" }, { name: "broken", output: "Download failed" }],
  pending: [], availableNotApplied: [], unchecked: [], skippedThemes: ["twentytwenty"], repairable: true,
};
const REPAIR = { kind: "constraint-changed" as const, name: "psr/log", from: "^1.0", to: "^1.1", why: "forms 2.1 needs psr/log 1.1." };
const recheck = (now: string, atUpdate: string, diff: string, answers: Fake["answers"] = []) => {
  const f = fake({
    states: [{ core: core("6.5.0"), plugins: [plugin("seo", "1.1"), plugin("forms", now)], themes: [] }],
    files: { "composer.json": COMPOSER_JSON, "composer.lock": FORMS(now) },
    answers: [...answers, [/git show 'base:/, FORMS("2.0")], [/git show 'upd:/, FORMS(atUpdate)], [/git diff --name-only 'upd'/, diff],
      [/composer audit/, '{"advisories": []}'], [/composer outdated/, '{"installed": []}']],
  });
  return { ...f, done: recheckUpdates({ run: f.run, docroot: ".", earlier: EARLIER, base: "base", before: "upd", repairs: [REPAIR] }) };
};

test("the recheck installs again, reruns the database upgrades and recomputes what was updated from the base lock", async () => {
  const { done, commands } = recheck("2.1", "2.0", "composer.json\ncomposer.lock\n");
  const { result } = await done;
  assert.ok(commands.includes("composer install --no-interaction"));
  assert.ok(commands.some((c) => c.endsWith("wp core update-db")));
  assert.deepEqual(result.updated, [EARLIER.updated[0], { name: "wpackagist-plugin/forms", kind: "plugin", from: "2.0", to: "2.1", via: "composer" }]);
  assert.deepEqual(result.databaseUpgrades.map((d) => [d.name, d.ok]), [["wordpress", true]]);
  assert.deepEqual(result.failed, [{ name: "broken", output: "Download failed" }], "Composer's failure is the repair's; WordPress's stands");
  assert.deepEqual([result.pending, result.repairs, result.repairFiles], [[], [REPAIR], ["composer.json", "composer.lock"]]);
});

test("a package the repair downgraded or moved to a new major, a theme it changed and plugin code it edited stay pending", async () => {
  const major = (await recheck("3.0", "2.1", "").done).result.pending;
  assert.deepEqual(major.map((p) => p.reason), ["the repair moved it to a new major, which it may not"]);
  const { result } = await recheck("2.0", "2.1", "wp-content/themes/twentytwenty/style.css\nwp-content/plugins/seo/seo.php\n").done;
  assert.deepEqual(result.pending.map((p) => [p.name, p.reason]), [
    ["wpackagist-plugin/forms", "the repair downgraded it, which it may not"],
    ["wp-content/themes/twentytwenty/style.css", "the repair changed a theme, which it may not"],
    ["wp-content/plugins/seo/seo.php", "the repair edited plugin code by hand, which it may not"],
  ]);
});

test("an install that still fails after the repair is failed and pending", async () => {
  const { result } = await recheck("2.1", "2.0", "", [[/composer install/, { exitCode: 2, output: "patch does not apply" }]]).done;
  assert.deepEqual(result.failed.at(-1), { name: "composer install", output: "patch does not apply" });
  assert.deepEqual(result.pending[0], { name: "composer install", kind: "package", version: "", offered: null, reason: "still fails to apply: patch does not apply" });
});

test("a failed Composer update makes the result repairable, and a dry run that does not resolve is pending", async () => {
  const { run } = fake({
    states: [{ core: core("6.5.0"), plugins: [plugin("forms", "2.0")], themes: [] }],
    files: { "composer.json": COMPOSER_JSON, "composer.lock": FORMS("2.0") },
    answers: [[/composer update .*-W --(dry-run|no-interaction)/, { exitCode: 2, output: "Your requirements could not be resolved" }],
      [/composer audit/, '{"advisories": []}'], [/composer outdated/, '{"installed": []}']],
  });
  const { result } = await applyUpdates({ run, docroot: "web" });
  assert.equal(result.repairable, true);
  assert.deepEqual(result.pending, [{ name: "composer", kind: "package", version: "", offered: null, reason: "does not resolve: Your requirements could not be resolved" }]);
});
