// Intent (CNV-38): the dark-mode moon on the theme switch stands upright, horns
// top and bottom, on both the web page and the desktop app. The moon path opens
// toward the upper right, so it takes rotate(45deg) to open to the right.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const pages = {
  web: join(import.meta.dirname, "../page/style.css"),
  desktop: join(import.meta.dirname, "../../../desktop/ui/status.css"),
};
const moonPath = "M13.5 9.6A6 6 0 0 1 6.4 2.5a6 6 0 1 0 7.1 7.1z";
const darkIcon = ':root[data-theme="dark"] #theme i::before {';

function darkIconRules(css: string): string[] {
  return css.split("\n").filter((line) => line.startsWith(darkIcon));
}

function moonTransform(css: string): string | undefined {
  const rule = darkIconRules(css).find((line) => line.includes(moonPath));
  return rule?.match(/[{;]\s*transform:\s*([^;}]+)/)?.[1].trim();
}

for (const [name, file] of Object.entries(pages)) {
  test(`${name}: the dark-mode moon is turned upright`, () => {
    const css = readFileSync(file, "utf8");
    assert.equal(moonTransform(css), "rotate(45deg)");
    assert.ok(!css.includes("rotate(-30deg)"), "the old sideways angle is gone");
  });
}

test("web and desktop turn the moon the same way", () => {
  const [web, desktop] = Object.values(pages).map((file) => moonTransform(readFileSync(file, "utf8")));
  assert.equal(web, desktop);
});

test("desktop: the moon.svg swap keeps the upright rotation", () => {
  const css = readFileSync(pages.desktop, "utf8");
  const swap = darkIconRules(css).find((line) => line.includes('url("moon.svg")'));
  assert.ok(swap, "the desktop app swaps in moon.svg");
  assert.ok(!/[{;]\s*transform:/.test(swap), "the swap sets no transform of its own");
  const svg = readFileSync(join(import.meta.dirname, "../../../desktop/ui/moon.svg"), "utf8");
  assert.ok(svg.includes(moonPath), "moon.svg draws the same crescent as the web page");
});
