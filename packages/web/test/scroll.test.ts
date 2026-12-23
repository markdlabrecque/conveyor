// Intent: CNV-19 - "The Conveyor desktop app keeps scrolling me up. I think it's on a page
// refresh or something." Done means the scroll position holds across every periodic redraw,
// on Now, Plans, run and Measures pages, and a reload by the desktop app returns to it.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's own script, served as it is.
import { place, recalled, remember } from "../page/scroll.js";

const storage = () => {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), items };
};

test("CNV-19: a periodic redraw of the same page keeps the reader's place", () => {
  // Now, Plans, run and Measures all redraw through this one path.
  assert.equal(place({ arrived: false, picked: false, first: false, before: 400, saved: null }), 400);
  assert.equal(place({ arrived: false, picked: false, first: false, before: 0, saved: null }), 0);
});

test("CNV-19: a new page starts at the top", () => {
  assert.equal(place({ arrived: true, picked: false, first: false, before: 400, saved: null }), 0);
});

test("CNV-19: a filter change on Measures starts at the top", () => {
  assert.equal(place({ arrived: false, picked: true, first: false, before: 400, saved: null }), 0);
});

test("CNV-19: the first draw after a reload returns to the place saved for the same page", () => {
  const s = storage();
  remember(s, "#/plans", 750);
  assert.equal(place({ arrived: true, picked: false, first: true, before: 0, saved: recalled(s, "#/plans") }), 750);
});

test("CNV-19: a place saved for another page is ignored", () => {
  const s = storage();
  remember(s, "#/now", 750);
  assert.equal(recalled(s, "#/plans"), null);
  assert.equal(place({ arrived: true, picked: false, first: true, before: 0, saved: recalled(s, "#/plans") }), 0);
});

test("CNV-19: remember then recalled round-trips the place", () => {
  const s = storage();
  remember(s, "#/runs/r-1", 123);
  assert.equal(recalled(s, "#/runs/r-1"), 123);
  remember(s, "#/runs/r-1", 0);
  assert.equal(recalled(s, "#/runs/r-1"), 0);
});

test("CNV-19: bad JSON or a storage that throws recalls nothing and does not throw", () => {
  const s = storage();
  s.items.set("conveyor-scroll", "{not json");
  assert.equal(recalled(s, "#/now"), null);
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.equal(recalled(broken, "#/now"), null);
  assert.doesNotThrow(() => remember(broken, "#/now", 10));
});
