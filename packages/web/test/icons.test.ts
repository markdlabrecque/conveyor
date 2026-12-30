// Intent: the page names a Home Screen icon and a favicon and asks to open full
// screen from the Home Screen, and the server serves both icons with the page's
// security headers and only to the hosts it serves the page to. The PNG must be
// exactly the bytes the ticket gave.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serveView } from "@conveyor/web";

const PNG_SHA256 = "d9078ac7aa11e39e2f819f23b44a4c64dd08c0ac83bd1e3b3092cd1ecc8c6185";

const statusWithHost = (url: string, host: string) =>
  new Promise<number>((done, failed) => {
    const asked = request(url, { headers: { host } }, (response) => {
      response.resume();
      done(response.statusCode!);
    });
    asked.on("error", failed);
    asked.end();
  });

test("the page links its icons and opens full screen from the Home Screen", async (t) => {
  const view = await serveView({ dataDir: join(tmpdir(), `conveyor-icons-${process.pid}-${Date.now()}`) });
  t.after(() => view.server.close());

  const head = (await (await fetch(view.url)).text()).split("</head>")[0]!;
  assert.match(head, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/);
  assert.match(head, /<link rel="icon"[^>]*href="\/favicon\.svg">/);
  assert.match(head, /<meta name="apple-mobile-web-app-capable" content="yes">/);
  assert.match(head, /<meta name="mobile-web-app-capable" content="yes">/);
  assert.doesNotMatch(head, /href="data:,"/);
});

test("the icons are served with the page's headers, to the page's hosts only", async (t) => {
  const view = await serveView({ dataDir: join(tmpdir(), `conveyor-icons-${process.pid}-${Date.now()}`) });
  t.after(() => view.server.close());

  const png = await fetch(new URL("/apple-touch-icon.png", view.url));
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  const bytes = Buffer.from(await png.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), PNG_SHA256);
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(bytes.subarray(12, 16).toString("latin1"), "IHDR");
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [180, 180]);

  const svg = await fetch(new URL("/favicon.svg", view.url));
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
  const text = await svg.text();
  assert.match(text, /viewBox="100 100 824 824"/);
  assert.match(text, /#3987e5/);

  for (const response of [png, svg]) {
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  }
  for (const path of ["/apple-touch-icon.png", "/favicon.svg"]) {
    assert.equal(await statusWithHost(new URL(path, view.url).href, "evil.example"), 403, path);
  }
});
