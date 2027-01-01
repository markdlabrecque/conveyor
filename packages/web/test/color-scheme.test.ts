// Intent (CNV-199): dropdowns stay dark in dark mode. The root tells the browser
// which theme is showing (color-scheme follows data-theme, not the OS), and the
// web page's select draws its own arrow in theme colours instead of WebKit's
// native light control. The desktop status screen gets color-scheme only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const pages = {
  web: join(import.meta.dirname, "../page/style.css"),
  desktop: join(import.meta.dirname, "../../../desktop/ui/status.css"),
};

/** Body of the top-level rule whose line starts with `selector`, up to its closing brace. */
function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`\n${selector}`);
  assert.ok(start >= 0, `rule ${selector} exists`);
  const open = start + 1 + selector.length;
  return css.slice(open, css.indexOf("}", open));
}

for (const [name, file] of Object.entries(pages)) {
  test(`${name}: color-scheme follows the theme shown on the root`, () => {
    const css = readFileSync(file, "utf8");
    assert.match(ruleBody(css, ":root {"), /(^|[\s;])color-scheme:\s*light\s*;/);
    assert.match(ruleBody(css, ':root[data-theme="dark"] {'), /(^|[\s;])color-scheme:\s*dark\s*;/);
  });
}

test("web: select turns off native appearance and draws its own arrow", () => {
  const body = ruleBody(readFileSync(pages.web, "utf8"), "select {");
  assert.match(body, /(^|[\s;])appearance:\s*none/);
  assert.match(body, /-webkit-appearance:\s*none/);
  const image = body.match(/background-image:\s*([^;]+);/)?.[1] ?? "";
  assert.match(image, /gradient\(/, "the arrow is drawn with gradients");
  assert.match(image, /var\(--/, "the arrow uses theme colours");
  assert.ok(!image.includes("url("), "no image file or data URI");
  assert.match(body, /background-color:\s*var\(--surface\)/);

  // The arrow sits at `right Npx` with a fixed size; the right padding must clear it
  // so long option text never runs under the arrow.
  const offsets = [...(body.match(/background-position:\s*([^;]+);/)?.[1] ?? "").matchAll(/right\s+(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(offsets.length > 0, "the arrow is positioned from the right");
  const size = Number(body.match(/background-size:\s*(\d+)px/)?.[1]);
  const pad = body.match(/padding:\s*(\d+)px\s+(\d+)px/);
  assert.ok(pad, "padding gives a right value");
  assert.ok(Number(pad[2]) > Math.max(...offsets) + size, "right padding clears the arrow");
});

test("desktop: select is left native (the status screen has no dropdown)", () => {
  const body = ruleBody(readFileSync(pages.desktop, "utf8"), "select {");
  assert.doesNotMatch(body, /appearance/);
});
