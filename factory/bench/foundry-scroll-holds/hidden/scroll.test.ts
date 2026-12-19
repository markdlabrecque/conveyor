// Hidden check, written from the ticket FND-19: "The Foundry desktop app keeps scrolling me up." Done means the scroll
// position holds across every periodic redraw of the page. The check serves the page from the real server, loads the
// scripts the server serves into a small stand-in for the browser, and drives the page by its timers and its hash. It
// names no function of the page's own: only the page and the scroll position.
//
// The ticket could not reproduce the loss in a real browser and names its own fix: save the position before the page is
// rebuilt and restore it after. The stand-in models what that fix guards against: a rebuilt page is empty for a moment, so
// the position falls to the top unless the page puts it back, by any means (scrollTo, scrollTop, an animation frame).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { serveView } from "@foundry/web";

type Listener = (event: unknown) => void;

class Element {
  tagName: string;
  children: unknown[] = [];
  attributes: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, unknown> = { setProperty() {}, removeProperty() {}, getPropertyValue: () => "" };
  hidden = false;
  textContent = "";
  scrollLeft = 0;
  page: Page;
  constructor(tag: string, page: Page) {
    this.tagName = tag.toUpperCase();
    this.page = page;
    // The page's finishing touches call more of the browser's element methods than the draw does; none of them moves the scroll.
    return new Proxy(this, { get: (target, name, receiver) => (name in target || typeof name === "symbol" ? Reflect.get(target, name, receiver) : () => undefined) });
  }
  get classList() { return { add() {}, remove() {}, toggle() {}, contains: () => false }; }
  get parentElement() { return null; }
  get nextElementSibling() { return null; }
  get offsetWidth() { return 0; }
  get scrollTop() { return this.page.scrollY; }
  set scrollTop(y: number) { this.page.scrollToPoint(Number(y)); }
  setAttribute(name: string, value: unknown) { this.attributes[name] = String(value); }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  toggleAttribute() {}
  addEventListener() {}
  append(...nodes: unknown[]) { this.children.push(...nodes); }
  after() {}
  replaceChildren(...nodes: unknown[]) {
    this.children = nodes;
    if (this.tagName === "MAIN") this.page.scrollY = 0;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
}

class Page {
  scrollY = 0;
  scrollX = 0;
  hash: string;
  listeners = new Map<string, Listener[]>();
  intervals: (() => void)[] = [];
  elements = new Map<string, Element>();
  constructor(hash: string) { this.hash = hash; }
  on(type: string, listener: Listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  fire(type: string) { for (const l of this.listeners.get(type) ?? []) l({ type }); }
  scrollTo(...a: unknown[]) {
    const y = typeof a[0] === "object" ? Number((a[0] as { top?: number }).top ?? this.scrollY) : Number(a[1]);
    this.scrollY = y;
    this.fire("scroll");
  }
  scrollToPoint(y: number) { this.scrollTo(0, y); }
  scrollBy(...a: unknown[]) { this.scrollToPoint(this.scrollY + (typeof a[0] === "object" ? Number((a[0] as { top?: number }).top ?? 0) : Number(a[1]))); }
  element(id: string) {
    if (!this.elements.has(id)) this.elements.set(id, new Element(id === "main" ? "main" : "div", this));
    return this.elements.get(id)!;
  }
}

const storage = (items: Map<string, string>) => ({
  getItem: (k: string) => items.get(k) ?? null,
  setItem: (k: string, v: string) => void items.set(k, String(v)),
  removeItem: (k: string) => void items.delete(k),
});

let view: Awaited<ReturnType<typeof serveView>>;
let scratch: string;
let loads = 0;
let clock = 0;
const realFetch = globalThis.fetch;
const realNow = Date.now;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), "hidden-scroll-"));
  view = await serveView({ dataDir: scratch, factory: scratch });
});
after(() => {
  view.server.closeAllConnections();
  view.server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Every script the page's html and the scripts themselves name, read from the server as a browser would. */
async function scripts(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const queue = [...(await (await fetch(view.url)).text()).matchAll(/<script[^>]*\ssrc="\/([^"]+)"/g)].map((m) => m[1]!);
  while (queue.length) {
    const name = queue.shift()!;
    if (found.has(name)) continue;
    const response = await fetch(new URL(name, view.url));
    assert.equal(response.status, 200, `the page names /${name} and the server does not serve it`);
    const text = await response.text();
    found.set(name, text);
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["']\.\/([\w.-]+\.js)["']/g)) queue.push(m[1]!);
  }
  return found;
}

/** Opens the page at a hash, with the storage a reload would keep, and returns it after its first draw. */
async function open(hash: string, session = new Map<string, string>(), local = new Map<string, string>()) {
  const files = await scripts();
  const dir = join(scratch, `load-${++loads}`);
  for (const [name, text] of files) {
    if (!name.endsWith(".js") || name === "theme.js") continue;
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');

  const page = new Page(hash);
  const documentElement = new Element("html", page);
  const document = {
    documentElement,
    scrollingElement: documentElement,
    body: new Element("body", page),
    head: new Element("head", page),
    getElementById: (id: string) => page.element(id),
    querySelector: (selector: string) => page.element(selector),
    querySelectorAll: () => [],
    createElement: (tag: string) => new Element(tag, page),
    createElementNS: (_ns: string, tag: string) => new Element(tag, page),
    activeElement: null,
    addEventListener() {},
  };
  const location = { get hash() { return page.hash; }, set hash(v: string) { page.hash = v; page.fire("hashchange"); }, href: "http://page/", pathname: "/" };
  const media = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const intervals: (() => void)[] = [];
  const globals: Record<string, unknown> = {
    document, location, sessionStorage: storage(session), localStorage: storage(local), matchMedia: media,
    history: { replaceState: (_s: unknown, _t: unknown, url: string) => { page.hash = url; }, scrollRestoration: "auto" },
    addEventListener: (type: string, listener: Listener) => page.on(type, listener),
    removeEventListener() {},
    scrollTo: (...a: unknown[]) => page.scrollTo(...a),
    scroll: (...a: unknown[]) => page.scrollTo(...a),
    MutationObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    scrollBy: (...a: unknown[]) => page.scrollBy(...a),
    requestAnimationFrame: (fn: (t: number) => void) => setTimeout(() => fn(realNow()), 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id as unknown as NodeJS.Timeout),
    window: globalThis, self: globalThis,
    innerHeight: 800, innerWidth: 1200,
    setInterval: (fn: () => void) => { intervals.push(fn); return 0; },
    fetch: (path: string | URL, init?: RequestInit) => realFetch(new URL(String(path), view.url), init),
  };
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [k, v] of Object.entries(globals)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  for (const k of ["scrollY", "scrollX", "pageYOffset", "pageXOffset"]) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { get: () => (page as unknown as Record<string, number>)[k.replace("pageYOffset", "scrollY").replace("pageXOffset", "scrollX")], configurable: true });
  }
  Date.now = () => realNow() + clock;
  const restore = () => {
    for (const [k, d] of saved) d ? Object.defineProperty(globalThis, k, d) : delete (globalThis as Record<string, unknown>)[k];
  };
  page.intervals = intervals;
  try {
    await import(pathToFileURL(join(dir, "app.js")).href);
    await settle();
  } catch (error) {
    restore();
    throw error;
  }
  return { page, tick: async () => { for (const fn of intervals) fn(); await settle(); }, restore };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const minute = () => { clock += 61_000; };

async function viewing<T>(hash: string, body: (opened: Awaited<ReturnType<typeof open>>) => Promise<T>, session?: Map<string, string>, local?: Map<string, string>) {
  const opened = await open(hash, session, local);
  try { return await body(opened); } finally { opened.restore(); Date.now = realNow; }
}

for (const hash of ["#/now", "#/plans"]) {
  test(`${hash}: the reader's place holds across a periodic redraw`, async () => {
    await viewing(hash, async ({ page, tick }) => {
      page.scrollToPoint(400);
      for (let i = 0; i < 3; i++) {
        minute();
        await tick();
        assert.equal(page.scrollY, 400, `after redraw ${i + 1}`);
      }
    });
  });
}

test("going to another page starts it at the top", async () => {
  await viewing("#/now", async ({ page }) => {
    page.scrollToPoint(400);
    page.hash = "#/plans";
    page.fire("hashchange");
    await settle();
    assert.equal(page.scrollY, 0);
  });
});
