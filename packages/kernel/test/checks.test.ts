// Intent: FOUN-48 piece 2 - a ticket check that passes on the old version is not proof; a failure that does not repeat is
// unstable; a check written by a model runs only if it is a Playwright test that reaches for nothing else; and what the new
// version newly measures (text over text, sideways scroll) is listed, and nothing the old version already had.
import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptChecks, byPoint, countLine, newlyMeasured, stand, type Standing } from "../src/checks.ts";
import type { Shot } from "../src/browse.ts";

const ok = (name: string, status: "passed" | "failed" | "skipped", message = "") => ({ name, status, message });

test("a check that passes before the change is already true, one that failed before is proof", () => {
  assert.equal(stand(ok("a", "passed"), ok("a", "passed"), undefined)?.standing, "already-true");
  assert.equal(stand(ok("a", "failed"), ok("a", "passed"), undefined)?.standing, "proof");
  assert.equal(stand(undefined, ok("a", "passed"), undefined)?.standing, "proof", "an old version that gave no answer is not a pass");
});

test("a failure that the fresh app does not repeat is unstable; one that repeats is failed, with the second message", () => {
  assert.equal(stand(ok("a", "passed"), ok("a", "failed", "first"), ok("a", "passed"))?.standing, "unstable");
  assert.deepEqual(stand(ok("a", "failed"), ok("a", "failed", "first"), ok("a", "failed", "second")), { name: "a", standing: "failed", message: "second" });
});

test("a check that was skipped or did not run is not counted", () => {
  assert.equal(stand(undefined, ok("a", "skipped"), undefined), null);
  assert.equal(stand(ok("a", "passed"), undefined, undefined), null);
});

const SOURCE = 'import { test, expect } from "@playwright/test";\ntest("x", async ({ page }) => { await page.goto("/"); await expect(page).toHaveTitle(/a/); });\n';

test("only a Playwright test that reaches for nothing else is accepted", () => {
  const { checks, rejected } = acceptChecks({
    checks: [
      { name: "fine", source: SOURCE },
      { name: "reads-files", source: `import fs from "node:fs";\n${SOURCE}` },
      { name: "other-import", source: `import x from "left-pad";\n${SOURCE}` },
      { name: "spawns", source: `${SOURCE}\nrequire("child_process");` },
      { name: "Bad Name", source: SOURCE },
      { name: "empty", source: "  " },
      { name: "fine", source: SOURCE },
      { name: "no-test", source: 'import { test } from "@playwright/test";' },
    ],
  });
  assert.deepEqual(checks.map((c) => c.name), ["fine"]);
  assert.equal(rejected.length, 7);
  assert.match(rejected.join("\n"), /reads-files: it reaches for something a check may not use/);
  assert.match(rejected.join("\n"), /other-import: it imports something other than @playwright\/test/);
});

// Intent: FOUN-75 - a check is never lost to the length of its name. The first is the name Conveyor dropped on Registry #302.
test("a name over 40 characters is cut to fit, and no two checks end up with one name", () => {
  const names = ["microsite-notice-lists-sections-and-links", "microsite-notice-lists-sections-and-link-targets", "microsite-notice-lists-sections-and-link", "workspace-notice-shows-on-phone-in-dark-mode"];
  const { checks, rejected } = acceptChecks({ checks: names.map((name) => ({ name, source: SOURCE })) });
  assert.deepEqual(rejected, []);
  assert.deepEqual(checks.map((c) => c.name), [
    "microsite-notice-lists-sections-and-li-2", "microsite-notice-lists-sections-and-li-3", "microsite-notice-lists-sections-and-link", "workspace-notice-shows-on-phone-in-dark",
  ]);
});

const shot = (view: "desktop" | "phone", measure: { sideways: boolean; overlaps: string[] }): Shot => ({ page: "retainers", view, png: Buffer.alloc(0), failedHosts: [], offline: false, measure });

test("a column heading that newly overlaps another, and a page that newly scrolls sideways, are listed; what was there before is not", () => {
  const before = [shot("desktop", { sideways: false, overlaps: ['"Plan" over "Notes"'] }), shot("phone", { sideways: false, overlaps: [] })];
  const after = [
    shot("desktop", { sideways: false, overlaps: ['"Plan" over "Notes"', '"Maintained" over "Tier"'] }),
    shot("phone", { sideways: true, overlaps: [] }),
  ];
  assert.deepEqual(newlyMeasured(before, after), [
    { page: "retainers", view: "desktop", kind: "overlap", detail: '"Maintained" over "Tier"' },
    { page: "retainers", view: "phone", kind: "sideways", detail: "the page scrolls sideways" },
  ]);
  assert.deepEqual(newlyMeasured(after, after), []);
});

// Intent: FOUN-70's approved plan - one check tests one approved point, results are by point and the worst counts (not met,
// could not check, met, already true), a point with no check or an unstable one could not be checked, and a run that was
// lost is no failure of the page.
const line = (point: number, standing: Standing, message = "", why?: string) => ({ name: `c${point}-${standing}`, point, standing, message, ...(why && { why }) });

test("a point takes the worst of its checks, and a point no check tests could not be checked", () => {
  const found = byPoint(["a", "b", "c", "d", "e"], [
    line(1, "proof"), line(1, "failed", "not there", "The page shows the old words."),
    line(2, "proof"), line(2, "unstable"),
    line(3, "already-true"), line(3, "proof"),
    line(4, "already-true"),
  ], "No check was written for this point.");
  assert.deepEqual(found.map((p) => [p.text, p.verdict, p.reason]), [
    ["a", "not-met", "The page shows the old words."],
    ["b", "could-not-check", "Its check failed once and then passed."],
    ["c", "met", ""],
    ["d", "already-true", ""],
    ["e", "could-not-check", "No check was written for this point."],
  ]);
  assert.equal(countLine(found), "2 of 5 met (1 by this change, 1 already true before); 1 not met, 2 could not check");
});

test("without approved points each check is its own result", () => {
  assert.deepEqual(byPoint([], [line(0, "proof")], "").map((p) => [p.text, p.verdict]), [["c0-proof", "met"]]);
});

test("a check whose run was lost is unchecked, on the first run or the second", () => {
  const lost = { ...ok("a", "failed"), notRun: "sign-in" as const };
  assert.deepEqual(stand(ok("a", "passed"), lost, undefined), { name: "a", standing: "unchecked", message: "The test sign-in did not work." });
  assert.equal(stand(ok("a", "failed"), ok("a", "failed", "x"), { ...ok("a", "failed"), notRun: "stopped" })?.standing, "unchecked");
});

test("with approved points, a check names one of them or is left out", () => {
  const got = acceptChecks({ checks: [{ name: "one", source: SOURCE, point: 2, already: true }, { name: "none", source: SOURCE }, { name: "far", source: SOURCE, point: 3 }] }, 2);
  assert.deepEqual(got.checks.map((c) => [c.name, c.point, c.already]), [["one", 2, true]]);
  assert.deepEqual(got.rejected, ["none: it names no approved point", "far: it names no approved point"]);
});
