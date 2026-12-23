// Intent: the first part of renaming Foundry to Conveyor - results already measured are found whichever name's
// folder holds them, and new ones are still written under Foundry.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratch } from "../../kernel/test/scratch.ts";
import { lastingPlaces } from "../src/records.ts";

test("the bench keeps its results where they are, under either name's folder", () => {
  const base = scratch("places");
  const env = { XDG_DATA_HOME: join(base, "share"), XDG_CACHE_HOME: join(base, "cache") };
  assert.equal(lastingPlaces(env).data, join(base, "share", "foundry", "bench"));
  mkdirSync(join(base, "share", "conveyor", "bench"), { recursive: true });
  assert.equal(lastingPlaces(env).data, join(base, "share", "conveyor", "bench"));
  mkdirSync(join(base, "share", "foundry"));
  assert.equal(lastingPlaces(env).data, join(base, "share", "foundry", "bench"));
});
