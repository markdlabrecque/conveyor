// Intent: CNV-131 - a run serves a copy of a live WordPress site: its own wp-config.php with the project's table
// prefix, the stored address rewritten to http://localhost:8080 (serialized values too), cron off, mail dropped,
// and wp-config.php, uploads and caches kept out of every checkpoint commit and left by the resume clean-up.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  environment, project, rewriteScript, site, SITE_URL, siteExcludes, siteLoaded, siteLoadOf, workflow, wpConfig, type SiteLoad,
} from "@conveyor/kernel";
import { git, write } from "./support.ts";
import { scratch } from "./scratch.ts";

const LOAD: SiteLoad = {
  snapshot: "/srv/snapshots/shop", docroot: "web", tablePrefix: "shop_", serve: "conveyor-serve",
  database: { host: "db", name: "wordpress", user: "wordpress", password: "it's" },
};

test("the run's wp-config.php holds the table prefix, the database, the local address, cron off and mail dropped", () => {
  const config = wpConfig(LOAD);
  assert.match(config, /^<\?php\n/);
  assert.match(config, /\$table_prefix = 'shop_';/);
  assert.match(config, /define\('DB_HOST', 'db'\);/);
  assert.match(config, /define\('DB_NAME', 'wordpress'\);/);
  assert.match(config, /define\('DB_PASSWORD', 'it\\'s'\);/, "values are escaped");
  assert.match(config, /define\('DB_CHARSET', 'utf8mb4'\);/);
  assert.match(config, /define\('WP_HOME', 'http:\/\/localhost:8080'\);/);
  assert.match(config, /define\('DISABLE_WP_CRON', true\);/);
  assert.match(config, /\$GLOBALS\['wp_filter'\]\['pre_wp_mail'\]\[PHP_INT_MAX\]\[\] = array\('function' => function \(\) \{ return true; \}/);
  assert.match(config, /'\/\.\.\/vendor\/autoload\.php'/, "the repository's autoloader, one folder above web/");
  assert.match(config, /require_once ABSPATH \. 'wp-settings\.php';\n$/);
  const key = (text: string) => /define\('AUTH_KEY', '([^']+)'\)/.exec(text)![1];
  assert.notEqual(key(config), key(wpConfig(LOAD)), "each config has fresh keys and salts");
  assert.match(wpConfig({ ...LOAD, docroot: "." }), /__DIR__ \. '\/vendor\/autoload\.php'/);
});

test("the address rewrite replaces both schemes of the old home, precisely and in every table of the prefix", () => {
  const script = rewriteScript();
  assert.match(script, /old=\$\(wp eval .*SELECT option_value FROM \$wpdb->options WHERE option_name = \\"home\\".* --skip-plugins --skip-themes\)/);
  assert.match(script, /for from in "http:\/\/\$bare" "https:\/\/\$bare"/);
  assert.match(script, /wp search-replace "\$from" http:\/\/localhost:8080 /);
  for (const flag of ["--precise", "--all-tables-with-prefix", "--skip-columns=guid"]) assert.ok(script.includes(flag), flag);
  assert.equal(SITE_URL, "http://localhost:8080");
});

test("wp-config.php, uploads and caches stay out of a commit and survive the resume clean-up", () => {
  const dir = scratch("site-excludes");
  git(dir, "init", "--quiet", "--initial-branch=main");
  assert.deepEqual(siteExcludes("web"), ["/web/wp-config.php", "/web/wp-content/uploads/", "/web/wp-content/cache/"]);
  assert.deepEqual(siteExcludes("."), ["/wp-config.php", "/wp-content/uploads/", "/wp-content/cache/"]);
  write(dir, {
    ".git/info/exclude": `${siteExcludes("web").join("\n")}\n`,
    "web/wp-config.php": "<?php\n", "web/wp-content/uploads/a.jpg": "jpeg", "web/wp-content/cache/x": "cached", "web/index.php": "<?php\n",
  });
  git(dir, "add", "--all");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--message", "step");
  assert.deepEqual(git(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n"), ["web/index.php"]);
  write(dir, { "web/stray.txt": "left by a step" });
  git(dir, "clean", "--quiet", "--force", "-d");
  assert.equal(git(dir, "status", "--porcelain"), "", "the clean-up took the stray file");
  const left = git(dir, "ls-files", "--others", "--ignored", "--exclude-standard").split("\n").sort();
  assert.deepEqual(left, ["web/wp-config.php", "web/wp-content/cache/x", "web/wp-content/uploads/a.jpg"]);
});

test("a site is loaded once a site step has succeeded, and only where the project and environment have site settings", () => {
  const flow = workflow("w", { title: "W", steps: { load: site(), other: site() }, flow: ["load"] });
  assert.equal(site().timeout, "30m");
  assert.equal(siteLoaded(flow, []), false);
  assert.equal(siteLoaded(flow, [{ step: "load", status: "failed", output: null }]), false);
  assert.equal(siteLoaded(flow, [{ step: "load", status: "succeeded", output: { url: SITE_URL } }]), true);
  const shop = project("shop", { repo: "/r", environment: "wordpress", gates: [], workflow: "w", site: { cms: "wordpress", docroot: "./web/", tablePrefix: "shop_" } });
  const plain = environment("wordpress", { image: "php" });
  const served = environment("wordpress", { image: "php", site: { serve: "conveyor-serve", database: LOAD.database } });
  assert.equal(siteLoadOf(shop, plain), null);
  assert.equal(siteLoadOf({ ...shop, site: undefined }, served), null);
  assert.deepEqual(siteLoadOf(shop, served, { XDG_DATA_HOME: "/data" }), {
    snapshot: "/data/conveyor-snapshots/shop", docroot: "web", tablePrefix: "shop_", serve: "conveyor-serve", database: LOAD.database,
  });
});
