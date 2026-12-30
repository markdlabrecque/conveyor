// Intent: CNV-131 - the site's database is kept as the run leaves it, and no uploads, caches or wp-config.php reach
// the package cache.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CACHE_PATHS, resettable } from "@conveyor/sandbox";

test("a kept service, such as a site's database, is neither copied nor put back nor started again", () => {
  const db = { name: "db", image: "mariadb:10.11", keep: true };
  const redis = { name: "redis", image: "redis:8" };
  const postgres = { name: "pg", image: "postgres:18-alpine", data: "/var/lib/postgresql", keep: false };
  assert.deepEqual(resettable([db, redis, postgres]), [redis, postgres]);
  assert.deepEqual(resettable([db]), []);
});

test("the package cache holds only package managers' caches in the home folder, never the site's files", () => {
  for (const path of CACHE_PATHS) {
    assert.ok(!path.startsWith("/") && !path.includes(".."), `${path} stays inside the home folder, not the workspace`);
    assert.doesNotMatch(path, /wp-content|uploads|wp-config/);
  }
});
