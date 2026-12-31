// Intent: CNV-137 - a site update passes only with no materially different page in the judge's opinion and nothing
// pending in the second check. A page the judge cannot judge, or gives no verdict for, fails; skipped themes and versions
// outside the constraints never count.
import assert from "node:assert/strict";
import { test } from "node:test";
import { siteVerdictOf, type CaptureOutput, type SiteUpdateResult } from "@conveyor/kernel";

const after = (...differ: string[]): Partial<CaptureOutput> => ({
  pairs: ["00-home", "01-news"].map((name) => ({ name, path: "/", differs: differ.includes(name), reasons: differ.includes(name) ? ["picture 1 differs"] : [] })),
  changed: differ,
});
const update = (extra: Partial<SiteUpdateResult> = {}) => ({ pending: [], skippedThemes: ["twentytwenty"], availableNotApplied: [{ name: "acme/lib", version: "1.0", latest: "2.0" }], ...extra });

test("no differing page and nothing pending passes, whatever themes and outside-constraint versions say", () => {
  assert.deepEqual(siteVerdictOf({ update: update(), after: after(), judge: null }), { passed: true, pages: [], pending: [] });
  const judge = { pages: [{ name: "01-news", verdict: "same" as const, reason: "Only the date changed." }] };
  assert.equal(siteVerdictOf({ update: update(), after: after("01-news"), judge }).passed, true);
});

test("a material page, one that cannot be judged and one with no verdict each fail", () => {
  const judge = { pages: [{ name: "00-home", verdict: "material" as const, reason: "The footer is gone." }, { name: "01-news", verdict: "cannot-judge" as const, reason: "The picture is missing." }] };
  assert.deepEqual(siteVerdictOf({ update: update(), after: after("00-home", "01-news"), judge }).pages, [
    { name: "00-home", reason: "The footer is gone." }, { name: "01-news", reason: "could not be judged: The picture is missing." },
  ]);
  assert.deepEqual(siteVerdictOf({ update: update(), after: after("01-news"), judge: null }), {
    passed: false, pages: [{ name: "01-news", reason: "the judge gave no verdict" }], pending: [],
  });
});

test("anything still pending fails the run, with identical pictures", () => {
  const pending = [{ name: "seo", kind: "plugin" as const, version: "1.0", offered: "1.1", reason: "still offered after the update" }];
  assert.deepEqual(siteVerdictOf({ update: update({ pending }), after: after(), judge: null }), {
    passed: false, pages: [], pending: [{ name: "seo", version: "1.0", offered: "1.1", reason: "still offered after the update" }],
  });
});
