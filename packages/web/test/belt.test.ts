// Unit tier: where the Now page's boxes stand and what counts as a move are plain
// functions of two reads. The motion itself is the browser's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error The page's own script, served as it is.
import { assignSpots, changes, SPOTS } from "../page/belt.js";
// @ts-expect-error The page's own script, served as it is.
import { boxLabel, boxTone } from "../page/now.js";

const at = (ticket: string, station: number, since = 0) => ({ project: "pilot", ticket, station, since });
const spots = (held: Map<string, { spot: number | null }>) => [...held].map(([key, v]) => [key, v.spot]).sort();

test("a box keeps its spot while others at its station come and go", () => {
  const first = assignSpots(new Map(), [at("A-1", 3, 1), at("A-2", 3, 2)]);
  assert.deepEqual(spots(first), [["pilot-A-1", 0], ["pilot-A-2", 1]]);
  const left = assignSpots(first, [at("A-1", 4, 9), at("A-2", 3, 2)]);
  assert.deepEqual(spots(left), [["pilot-A-1", 0], ["pilot-A-2", 1]]);
  // A newcomer takes the spot left free.
  assert.deepEqual(spots(assignSpots(left, [at("A-2", 3, 2), at("A-3", 3, 10)])), [["pilot-A-2", 1], ["pilot-A-3", 0]]);
});

test("a station shows only so many boxes, and one waiting takes a spot when it frees", () => {
  const all = [1, 2, 3, 4].map((n) => at(`A-${n}`, 3, n));
  const full = assignSpots(new Map(), all);
  assert.equal(full.get("pilot-A-4")?.spot, null);
  assert.equal(([...full.values()] as { spot: number | null }[]).filter((v) => v.spot !== null).length, SPOTS);
  assert.equal(assignSpots(full, all.slice(1)).get("pilot-A-4")?.spot, 0);
});

test("the moves between two reads: forward on the belt, back by crane, new, merged and gone", () => {
  const held = assignSpots(new Map(), [at("A-1", 1), at("A-2", 6), at("A-3", 6), at("A-4", 2), at("A-5", 5)]);
  assert.deepEqual(changes(held, [at("A-1", 3), at("A-2", 0), at("A-5", 5), at("A-6", 0)], { project: "pilot", ticket: "A-3" }), [
    { key: "pilot-A-3", kind: "merged" },
    { key: "pilot-A-4", kind: "gone" },
    { key: "pilot-A-1", kind: "forward" },
    { key: "pilot-A-2", kind: "back" },
    { key: "pilot-A-6", kind: "enter" },
  ]);
  assert.deepEqual(changes(held, [at("A-1", 1), at("A-2", 6), at("A-3", 6), at("A-4", 2), at("A-5", 5)], null), []);
});

test("a box carries its ticket's number and its card's colour", () => {
  assert.deepEqual(["GH-7", "PLT-106", "fix"].map((ticket) => boxLabel({ ticket })), ["7", "106", "fix"]);
  assert.deepEqual(["stop", "pr", "line", "building"].map((state) => boxTone({ state })), ["stop", "yours", "idle", ""]);
});

test("the belt's +N marker has its own class, apart from the Measures button's .more", () => {
  const css = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  const shared = css.match(/(^|[\s,}])\.more\s*[,{][^}]*}/g) ?? [];
  assert.ok(shared.length > 0, "the Measures button keeps its .more rule");
  for (const rule of shared) assert.doesNotMatch(rule, /position:\s*absolute/, rule);
  assert.match(css, /\.belt-more\s*\{[^}]*position:\s*absolute/);
  const belt = readFileSync(new URL("../page/belt.js", import.meta.url), "utf8");
  assert.ok(!belt.includes('".more"') && !belt.includes('"more")'), "belt.js uses belt-more, not the shared class");
});
