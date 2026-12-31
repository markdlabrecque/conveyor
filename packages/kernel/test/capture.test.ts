// Intent: CNV-132 - a capture of every listed page: more than the browser step's 4 pages, a tall page in slices of at
// most 4000 px, visible PHP errors, a 404 kept as a status, a page that does not load, and the list read at the base
// commit. The browser's lines here are written by hand in the format the sandbox's script writes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPTURE_VIEW, capturePagesAt, CONVEYOR_BROWSER, MAX_PAGES, MAX_SLICE, phpErrors, readCapture, VIEWS, encode } from "../src/index.ts";
import { commitAll, git, write } from "./support.ts";
import { scratch } from "./scratch.ts";

const png = (width: number, height: number) => encode({ width, height, data: Buffer.alloc(width * height * 4, 255) }).toString("base64");
const pages = ["00-home", "01-about", "02-shop", "03-tall", "04-missing", "05-slow"].map((name, i) => ({ name, path: i ? `/${name.slice(3)}/` : "/" }));
const line = (event: object) => JSON.stringify(event);
const page = (name: string, extra: object = {}) => line({ t: "page", name, path: "/", status: 200, text: "Welcome", hosts: [], pictures: [{ top: 0, png: png(1440, 900) }], ...extra });

test("every page of a list longer than 4 comes back, in the list's order, at its own 1440 px view", () => {
  const out = [line({ t: "net", internet: false }), ...[...pages].reverse().map((p) => page(p.name))].join("\n");
  const captured = readCapture(out, pages);
  assert.deepEqual(captured.pages.map((p) => [p.name, p.status, p.pictures.length]), pages.map((p) => [p.name, 200, 1]));
  assert.ok(captured.pages.length > MAX_PAGES);
  assert.equal(captured.pages[0]!.pictures[0]!.width, 1440);
  assert.equal(CAPTURE_VIEW.width, 1440);
  assert.match(CAPTURE_VIEW.label, /full page, 1440 px/);
  assert.equal(MAX_SLICE, 4000);
  assert.match(CONVEYOR_BROWSER.image, /^mcr\.microsoft\.com\/playwright:v1\.59\.1-noble@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(VIEWS, { desktop: 1280, phone: 390 });
  assert.equal(MAX_PAGES, 4);
});

test("a tall page keeps each slice of at most 4000 px, and a slice over that is a note", () => {
  const tall = [{ top: 0, png: png(1440, 4000) }, { top: 4000, png: png(1440, 4000) }, { top: 8000, png: png(1440, 1200) }];
  const captured = readCapture([page("03-tall", { pictures: tall }), page("00-home", { pictures: [{ top: 0, png: png(1440, 4001) }] })].join("\n"), pages);
  const shot = captured.pages.find((p) => p.name === "03-tall")!;
  assert.deepEqual(shot.pictures.map((p) => [p.top, p.width, p.height]), [[0, 1440, 4000], [4000, 1440, 4000], [8000, 1440, 1200]]);
  assert.deepEqual(captured.pages[0]!.pictures, []);
  assert.match(captured.notes.join("\n"), /00-home picture 1: 1440 by 4001 is over 1440 by 4000/);
});

test("visible PHP errors are found, and a plain warning is not one", () => {
  const text = [
    "Fatal error: Uncaught Error: Call to undefined function x() in /var/www/web/wp-content/plugins/x.php on line 3",
    "Warning: Undefined variable $y in /var/www/web/wp-content/themes/t/index.php on line 9",
    "There has been a critical error on this website.",
    "Warning: be careful",
    "Our shop is open",
  ].join("\n");
  const captured = readCapture(page("02-shop", { status: 500, text }), pages);
  const shop = captured.pages.find((p) => p.name === "02-shop")!;
  assert.equal(shop.status, 500);
  assert.equal(shop.failed, undefined);
  assert.equal(shop.phpErrors.length, 3);
  assert.match(shop.phpErrors[0]!, /^Fatal error/);
  assert.deepEqual(phpErrors("Warning: be careful\nParse error: syntax error"), ["Parse error: syntax error"]);
});

test("a 404 is a recorded status, a timeout or no response is a failed load, and a page never reported is failed too", () => {
  const out = [
    page("04-missing", { status: 404, text: "Not found" }),
    line({ t: "page", name: "05-slow", path: "/slow/", status: null, failed: "page.goto: Timeout 5000ms exceeded.", text: "", hosts: [], pictures: [] }),
    line({ t: "page", name: "01-about", path: "/about/", status: null, hosts: [], pictures: [] }),
  ].join("\n");
  const captured = readCapture(out, pages);
  const by = (name: string) => captured.pages.find((p) => p.name === name)!;
  assert.equal(by("04-missing").status, 404);
  assert.equal(by("04-missing").failed, undefined);
  assert.equal(by("04-missing").pictures.length, 1);
  assert.deepEqual([by("05-slow").status, by("05-slow").failed, by("05-slow").pictures], [null, "page.goto: Timeout 5000ms exceeded.", []]);
  assert.equal(by("01-about").failed, "the page gave no response");
  assert.deepEqual([by("00-home").status, by("00-home").failed], [null, "the browser gave no answer"]);
});

test("the outside hosts a page asked for are listed, and a browser that reached the internet is refused", () => {
  const captured = readCapture(page("00-home", { hosts: ["fonts.test.invalid", "cdn.test.invalid", "fonts.test.invalid"] }), pages);
  assert.deepEqual(captured.pages[0]!.hosts, ["cdn.test.invalid", "fonts.test.invalid"]);
  assert.throws(() => readCapture([line({ t: "net", internet: true }), page("00-home")].join("\n"), pages), /reached the internet/);
});

test("the page list is read at the base commit, and a missing or invalid one is refused with its problems", async () => {
  const dir = scratch("capture-list");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "README.md": "site\n" });
  commitAll(dir, "chore: start");
  const none = git(dir, "rev-parse", "HEAD");
  write(dir, { ".claude/ab-screenshot.json": JSON.stringify({ pages: pages.slice(0, 5) }) });
  commitAll(dir, "chore: list pages");
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, { ".claude/ab-screenshot.json": JSON.stringify({ pages: [{ name: "x", path: "/x" }] }) });
  commitAll(dir, "chore: change the list");
  write(dir, { ".claude/ab-screenshot.json": "{not json" });
  commitAll(dir, "chore: break the list");
  const broken = git(dir, "rev-parse", "HEAD");
  assert.deepEqual(await capturePagesAt(dir, base), pages.slice(0, 5));
  await assert.rejects(capturePagesAt(dir, none), /\.claude\/ab-screenshot\.json is missing at the base commit/);
  await assert.rejects(capturePagesAt(dir, broken), /is not JSON/);
});
