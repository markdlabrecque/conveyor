// Hidden check, written from the delivered change of FND-19: "The Foundry desktop app keeps scrolling me up." Done means
// the scroll position holds across every periodic redraw, and a reload by the desktop app returns to it. The page's
// decision about where to stand after a draw is a pure function of its inputs in page/scroll.js, which is what is run.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's own script, served as it is.
import { place, recalled, remember } from "../packages/web/page/scroll.js";

const storage = () => {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
};

test("a periodic redraw of the same page keeps the reader's place", () => {
  assert.equal(place({ arrived: false, picked: false, first: false, before: 400, saved: null }), 400);
});

test("a new page, and a changed filter, start at the top", () => {
  assert.equal(place({ arrived: true, picked: false, first: false, before: 400, saved: null }), 0);
  assert.equal(place({ arrived: false, picked: true, first: false, before: 400, saved: null }), 0);
});

test("the first draw after a reload returns to the place saved for that page, and for no other", () => {
  const s = storage();
  remember(s, "#/plans", 750);
  assert.equal(place({ arrived: true, picked: false, first: true, before: 0, saved: recalled(s, "#/plans") }), 750);
  assert.equal(recalled(s, "#/now"), null);
});
