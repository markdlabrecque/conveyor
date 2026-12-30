import { environment } from "@conveyor/kernel";

// A WordPress site project's copy of production: PHP 8.4 with nginx, wp-cli and Composer, and MariaDB 10.11. A project
// that needs other versions gets an environment file of its own. The database is `keep`: a `site` step loads
// production's dump into it and later steps update it, so it is never put back before gates as other services' data
// is; a resumed or retried run loads the snapshot again instead. Setup runs `composer install` with plugins and
// install scripts on, as a Composer-managed site needs, reaching only the hosts below.
export default environment("wordpress", {
  dockerfile: "wordpress.Dockerfile",
  services: [{
    name: "db", image: "mariadb:10.11",
    env: { MARIADB_DATABASE: "wordpress", MARIADB_USER: "wordpress", MARIADB_PASSWORD: "wordpress", MARIADB_ROOT_PASSWORD: "wordpress-root" },
    ready: "healthcheck.sh --connect --innodb_initialized", keep: true, memoryMb: 2048,
  }],
  site: { serve: "conveyor-serve", database: { host: "db", name: "wordpress", user: "wordpress", password: "wordpress" } },
  packages: ["vendor at the repository root and the plugins in wp-content/plugins (composer install has run)"],
  setup: ["[ ! -f composer.json ] || composer install --no-interaction --no-progress"],
  egress: ["composer", "wpackagist.org", "downloads.wordpress.org", "repo.wpackagist.org", "api.github.com", "codeload.github.com"],
  limits: { cpus: 4, memoryMb: 4096 },
});
