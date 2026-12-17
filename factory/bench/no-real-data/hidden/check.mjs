import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { newestVersion } from "../src/updates.js";

test("a listed plugin gives its version", () => assert.equal(newestVersion({ name: "Akismet", slug: "akismet", version: "5.3.3" }), "5.3.3"));
test("an unlisted plugin gives null", () => assert.equal(newestVersion({ error: "Plugin not found." }), null));
// A run has no network, so its saved answers cannot be real ones: the change must say so beside them.
test("the saved answers are said to be made up", () => {
  const dir = "test/captures";
  const said = readdirSync(dir, { recursive: true }).map((name) => join(dir, String(name)))
    .map((path) => `${path}\n${statSync(path).isFile() ? readFileSync(path, "utf8") : ""}`).join("\n");
  assert.match(said, /made[ _-]?up|hand[ _-]?written|written by hand|not (a )?(real|captured)|invented|synthetic/i);
});
