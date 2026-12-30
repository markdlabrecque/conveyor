// A run's working copy of a site project's website: production's database and uploaded files, served at one address.
// Pure text and data: the sandbox runs what these build. Nothing here reads a row or a file of the snapshot.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { siteOf } from "./preflight.ts";
import type { Environment, Project, StepRecord, Workflow } from "./types.ts";

/** Where the run's copy of the site answers, inside the run's container. */
export const SITE_URL = "http://localhost:8080";

export interface SiteDatabase { host: string; name: string; user: string; password: string }

/** What loading a site needs: the project's snapshot and site settings, and how the environment serves them. */
export interface SiteLoad {
  /** The snapshot folder on this computer: db.sql.gz and files/. */
  snapshot: string;
  /** The site's root inside the repository, without a leading "./": "." or "web". */
  docroot: string;
  tablePrefix: string;
  /** Starts the web server in the background, from the repository root, with SITE_ROOT set to the docroot. */
  serve: string;
  database: SiteDatabase;
}

/** The load of a project's site, or null when the project or its environment has no site settings. */
export function siteLoadOf(project: Project, environment: Environment, env: NodeJS.ProcessEnv = process.env): SiteLoad | null {
  const site = siteOf(project, env);
  if (!site || !environment.site) return null;
  return {
    snapshot: site.snapshot, docroot: posix.normalize(site.docroot).replace(/\/+$/, ""), tablePrefix: site.tablePrefix,
    serve: environment.site.serve, database: { ...environment.site.database },
  };
}

/** A path inside the docroot, from the repository root. */
const inRoot = (docroot: string, path: string) => (docroot === "." ? path : `${docroot}/${path}`);

/** A PHP single-quoted string. */
const php = (text: string) => `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

const SALTS = ["AUTH_KEY", "SECURE_AUTH_KEY", "LOGGED_IN_KEY", "NONCE_KEY", "AUTH_SALT", "SECURE_AUTH_SALT", "LOGGED_IN_SALT", "NONCE_SALT"];

/**
 * The run's own wp-config.php, written at <docroot>/wp-config.php. Production's is never used: its keys, hosts and
 * caches stay out of the run. Cron is off and wp_mail() sends nothing but says it did, so a page that mails goes on.
 * A Composer-managed core in <docroot>/wp/ is found too, with the content folder left at <docroot>/wp-content.
 */
export function wpConfig(load: SiteLoad): string {
  const { database: db } = load;
  const define = (name: string, value: string) => `define(${php(name)}, ${value});`;
  const up = load.docroot === "." ? "" : "/..".repeat(load.docroot.split("/").length);
  return [
    "<?php",
    "// Written by Conveyor for this run's copy of the site. It is never committed.",
    define("DB_NAME", php(db.name)), define("DB_USER", php(db.user)), define("DB_PASSWORD", php(db.password)),
    define("DB_HOST", php(db.host)), define("DB_CHARSET", php("utf8mb4")), define("DB_COLLATE", php("")),
    `$table_prefix = ${php(load.tablePrefix)};`,
    ...SALTS.map((name) => define(name, php(randomBytes(48).toString("base64")))),
    define("WP_HOME", php(SITE_URL)),
    define("DISABLE_WP_CRON", "true"), define("WP_ENVIRONMENT_TYPE", php("local")), define("AUTOMATIC_UPDATER_DISABLED", "true"),
    define("WP_DEBUG", "false"),
    "// No mail leaves the run: wp_mail() returns true before anything is sent.",
    "$GLOBALS['wp_filter']['pre_wp_mail'][PHP_INT_MAX][] = array('function' => function () { return true; }, 'accepted_args' => 1);",
    "if (file_exists(__DIR__ . '/wp-settings.php')) {",
    "  if (!defined('ABSPATH')) define('ABSPATH', __DIR__ . '/');",
    "} else {",
    "  if (!defined('ABSPATH')) define('ABSPATH', __DIR__ . '/wp/');",
    "  define('WP_CONTENT_DIR', __DIR__ . '/wp-content');",
    `  define('WP_CONTENT_URL', ${php(`${SITE_URL}/wp-content`)});`,
    "}",
    `if (file_exists(__DIR__ . ${php(`${up}/vendor/autoload.php`)})) require_once __DIR__ . ${php(`${up}/vendor/autoload.php`)};`,
    "require_once ABSPATH . 'wp-settings.php';",
    "",
  ].join("\n");
}

/** The site's paths that no checkpoint commit and no package cache holds, as lines of .git/info/exclude. */
export function siteExcludes(docroot: string): string[] {
  const root = posix.normalize(docroot).replace(/\/+$/, "");
  return ["wp-config.php", "wp-content/uploads/", "wp-content/cache/"].map((path) => `/${inRoot(root, path)}`);
}

/**
 * Rewrites the stored site address to SITE_URL, run where WordPress's core is. wp-cli unserializes each value before it replaces
 * and serializes it again, so serialized data keeps its lengths. Both schemes of the old address are replaced.
 */
export function rewriteScript(): string {
  const flags = "--all-tables-with-prefix --precise --skip-columns=guid --skip-plugins --skip-themes --quiet";
  return [
    "set -e",
    // Read from the table: WP_HOME in the run's wp-config.php would answer SITE_URL for `wp option get home`.
    `old=$(wp eval 'global $wpdb; echo $wpdb->get_var("SELECT option_value FROM $wpdb->options WHERE option_name = \\"home\\"");' --skip-plugins --skip-themes)`,
    'old=${old%/}; bare=${old#http://}; bare=${bare#https://}',
    // No stored address: nothing is replaced, rather than every "http://".
    '[ -n "$bare" ] || exit 3',
    `for from in "http://$bare" "https://$bare"; do`,
    `  [ "$from" = ${SITE_URL} ] || wp search-replace "$from" ${SITE_URL} ${flags}`,
    "done",
  ].join("\n");
}

/** Whether a run has loaded its site: a `site` step of the workflow has succeeded. */
export function siteLoaded(workflow: Workflow, records: StepRecord[]): boolean {
  return records.some((r) => r.status === "succeeded" && workflow.steps[r.step]?.kind === "site");
}
