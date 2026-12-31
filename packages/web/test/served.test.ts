// Intent: every script the page loads, followed from index.html through each
// static import, is served by the web server, so a new page file cannot be
// left out of the served list.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serveView } from "@conveyor/web";

const SCRIPT = /<script\b[^>]*\bsrc="([^"]+)"/g;
const IMPORT = /(?:^|[\s;])(?:import|export)\s*(?:[^"';]*?\sfrom\s*)?["']([^"']+)["']/g;

test("every script the page loads or imports is served", async (t) => {
  const view = await serveView({ dataDir: join(tmpdir(), `conveyor-served-${process.pid}-${Date.now()}`) });
  t.after(() => view.server.close());

  const page = await fetch(view.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  const queue = [...html.matchAll(SCRIPT)].map((match) => new URL(match[1], view.url).pathname);
  const seen = new Set(queue);
  while (queue.length) {
    const path = queue.shift()!;
    const response = await fetch(new URL(path, view.url));
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /^text\/javascript/, path);
    const base = new URL(path, view.url);
    for (const match of (await response.text()).matchAll(IMPORT)) {
      const next = new URL(match[1], base).pathname;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  for (const known of ["/app.js", "/metrics.js", "/contents.js", "/answer.js", "/clutter.js", "/diagnosis.js"]) assert.ok(seen.has(known), `the walk reached ${known}`);
});
