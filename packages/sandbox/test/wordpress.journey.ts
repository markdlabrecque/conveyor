// Intent: CNV-131 - on real Docker and the real Composer and WordPress downloads, a run serves a copy of a WordPress
// site: a made-up Composer-managed site and a made-up snapshot built here (shop.example.test, "Made-up Shop", one
// probe upload; nothing is captured from a real site) load into the wordpress environment and answer at
// http://localhost:8080 with the address rewritten, serialized values too; wp-config.php and uploads stay out of a
// checkpoint, the site answers again after the restart, the database is not put back, cron is off and mail is dropped.
// Run by hand: npm run test:sandbox.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { siteLoadOf, type Project } from "@conveyor/kernel";
import { DockerExecutor } from "@conveyor/sandbox";
import wordpress from "../../../factory/environments/wordpress.ts";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const environment = { ...wordpress, dockerfileText: readFileSync(new URL("../../../factory/environments/wordpress.Dockerfile", import.meta.url), "utf8") };

/** A made-up Composer-managed site: WordPress's core in web/wp, a theme that prints the site's name and home link. */
function site(): string {
  const dir = scratch("made-up-shop");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, {
    "composer.json": JSON.stringify({
      require: { "johnpbloch/wordpress-core-installer": "^2.0", "johnpbloch/wordpress-core": "^6.7" },
      extra: { "wordpress-install-dir": "web/wp" },
      config: { "allow-plugins": { "johnpbloch/wordpress-core-installer": true } },
    }, null, 2),
    ".gitignore": "/vendor/\n/web/wp/\n",
    "web/index.php": "<?php\ndefine('WP_USE_THEMES', true);\nrequire __DIR__ . '/wp/wp-blog-header.php';\n",
    "web/wp-content/themes/plain/style.css": "/*\nTheme Name: Plain\n*/\n",
    "web/wp-content/themes/plain/index.php": "<?php\necho '<h1>' . esc_html(get_bloginfo('name')) . '</h1><a href=\"' . esc_url(home_url('/shop/')) . '\">shop</a>';\n",
  });
  commitAll(dir, "chore: a made-up shop");
  return dir;
}

/** Production's wp-config.php as the made-up shop might have it, only to build the made-up snapshot. */
const PRODUCTION_CONFIG = `<?php
define('DB_NAME', 'wordpress'); define('DB_USER', 'wordpress'); define('DB_PASSWORD', 'wordpress'); define('DB_HOST', 'db');
$table_prefix = 'shop_';
define('ABSPATH', __DIR__ . '/wp/');
define('WP_CONTENT_DIR', __DIR__ . '/wp-content');
require_once ABSPATH . 'wp-settings.php';
`;

test("a run serves a made-up WordPress snapshot at http://localhost:8080, and keeps it out of commits", async () => {
  const repo = site();
  const runId = `wordpress-${process.pid}`;
  const workspace = await new DockerExecutor().prepare({
    runId, project: "made-up-shop", dir: join(scratch("runs"), runId), repo, baseCommit: git(repo, "rev-parse", "HEAD"), environment,
  });
  const signal = () => AbortSignal.timeout(5 * 60_000);
  const sh = async (command: string) => {
    const { exitCode, output } = await workspace.run(command, signal());
    assert.equal(exitCode, 0, `${command}\n${output}`);
    return output;
  };
  const wp = (args: string) => sh(`cd web/wp && wp ${args}`);
  try {
    await workspace.setup!();

    // The made-up snapshot, built in the run as a separate process would build it from production.
    await sh(`cat > web/wp-config.php <<'EOF'\n${PRODUCTION_CONFIG}EOF`);
    await wp("core install --url=https://shop.example.test --title='Made-up Shop' --admin_user=admin --admin_password=made-up --admin_email=admin@shop.example.test --skip-email");
    await wp("theme activate plain");
    await wp(`option add conveyor_probe --format=json '{"link":"https://shop.example.test/shop/","note":"made up"}'`);
    const snapshot = scratch("snapshot");
    mkdirSync(join(snapshot, "files", "2026", "01"), { recursive: true });
    writeFileSync(join(snapshot, "files", "2026", "01", "probe.txt"), "made-up upload\n");
    writeFileSync(join(snapshot, "db.sql.gz"), execFileSync("docker", ["exec", "--env", "MYSQL_PWD=wordpress", workspace.container, "sh", "-c", "mariadb-dump -h db -u wordpress wordpress | gzip"], { maxBuffer: 256 * 1024 * 1024 }));
    await sh("rm web/wp-config.php");

    const project: Project = { type: "project", id: "made-up-shop", repo, environment: "wordpress", gates: [], workflow: "w", site: { cms: "wordpress", docroot: "web", tablePrefix: "shop_", snapshot } };
    await workspace.loadSite!(siteLoadOf(project, environment)!, signal());

    const home = await sh("curl -s http://localhost:8080/");
    assert.match(home, /Made-up Shop/);
    assert.match(home, /href="http:\/\/localhost:8080\/shop\/"/);
    assert.doesNotMatch(home, /shop\.example\.test/);
    assert.match(await wp("option get conveyor_probe --format=json"), /"link":"http:\\?\/\\?\/localhost:8080\\?\/shop\\?\/"/);
    assert.match(await wp(`eval 'global $wpdb; echo $wpdb->get_var("SELECT option_value FROM $wpdb->options WHERE option_name = \\"home\\"");'`), /^http:\/\/localhost:8080$/m);
    assert.equal(await sh("curl -s http://localhost:8080/wp-content/uploads/2026/01/probe.txt"), "made-up upload\n");

    await sh("echo changed > web/wp-content/themes/plain/changed.txt");
    const commit = await workspace.checkpoint(1);
    const files = execFileSync("git", ["-C", workspace.repository, "show", "--name-only", "--format=", commit], { encoding: "utf8" });
    assert.match(files, /changed\.txt/);
    assert.doesNotMatch(files, /wp-config\.php|uploads|cache/);
    assert.match(await sh("curl -s http://localhost:8080/"), /Made-up Shop/, "served again after the checkpoint's restart");

    await workspace.resetServices!();
    assert.match(await wp("option get conveyor_probe --format=json"), /localhost:8080/, "the database is not put back");

    // PHPMailer is never set up, so nothing is sent; wp_mail() still says it was.
    const mail = `add_action("phpmailer_init", function () { echo "SENT "; }); var_export(DISABLE_WP_CRON); echo " "; var_export(wp_mail("someone@example.test", "s", "b"));`;
    assert.equal((await wp(`eval '${mail}'`)).trim(), "true true");
  } finally {
    await workspace.dispose();
  }
});
