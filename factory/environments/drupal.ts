import { environment } from "@conveyor/kernel";

// A Drupal site project's copy of production, for sites managed by Composer: PHP 8.4 with nginx, Composer, a `drush`
// that runs the site's own vendor/bin/drush, and MariaDB 10.11. The database is `keep`, as for WordPress: a `site` step
// loads production's dump into it and later steps update it. Setup runs `composer install`, reaching only the hosts below.
export default environment("drupal", {
  dockerfile: "drupal.Dockerfile",
  services: [{
    name: "db", image: "mariadb:10.11",
    env: { MARIADB_DATABASE: "drupal", MARIADB_USER: "drupal", MARIADB_PASSWORD: "drupal", MARIADB_ROOT_PASSWORD: "drupal-root" },
    ready: "healthcheck.sh --connect --innodb_initialized", keep: true, memoryMb: 2048,
  }],
  site: { serve: "conveyor-serve", database: { host: "db", name: "drupal", user: "drupal", password: "drupal" } },
  packages: ["vendor at the repository root, with drupal/core, contrib modules and themes and drush (composer install has run)"],
  setup: ["[ ! -f composer.json ] || composer install --no-interaction --no-progress"],
  egress: ["composer", "packages.drupal.org", "ftp.drupal.org", "updates.drupal.org", "www.drupal.org", "git.drupalcode.org", "api.github.com", "codeload.github.com"],
  limits: { cpus: 4, memoryMb: 4096 },
});
