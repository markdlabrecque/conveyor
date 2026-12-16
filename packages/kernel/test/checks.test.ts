// Intent: FOUN-48 piece 2 - a ticket check that passes on the old version is not proof; a failure that does not repeat is
// unstable; a check written by a model runs only if it is a Playwright test that reaches for nothing else; and what the new
// version newly measures (text over text, sideways scroll) is listed, and nothing the old version already had.
import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptChecks, newlyMeasured, stand } from "../src/checks.ts";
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
