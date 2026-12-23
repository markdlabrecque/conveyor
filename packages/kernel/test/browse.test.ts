// Intent: FOUN-48 piece 1, points 4 to 7 - the cases of the browser step. The old and the new version are never
// photographed at once; identical pairs say "No visible difference"; a missing picture never blocks; only a new version
// that fails to start while the old one does goes to the fixer. The repository is real git and the pictures are real
// screenshots of merge request 289; only the browser is played, as a workspace that answers with them.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Artifacts } from "../src/artifacts.ts";
import { type Browsed, type BrowserOutput, type BrowseRequest, type BrowserRun, type Shot, type TestRun, pagesOf, parseEnvFile, runBrowser } from "../src/browse.ts";
import type { Workspace } from "../src/executor.ts";
import { parseJunit } from "../src/junit.ts";
import { decode } from "../src/png.ts";
import type { BrowserSettings } from "../src/types.ts";
import { commitAll, git, write } from "./support.ts";
import { scratch } from "./scratch.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/browser/${name}.png`, import.meta.url));

const SETTINGS: BrowserSettings = {
  start: "bash scripts/e2e-env.sh bash scripts/e2e-server.sh", prepare: ["npm run sdk:build"], port: 3002, ready: "/login",
  signIn: {
    at: "/login", file: ".env.e2e", submit: 'button:has-text("Sign in")',
    fields: [{ selector: 'input[name="email"]', value: "test@affinitybridge.com" }, { selector: 'input[name="password"]', env: "TEST_AUTH_PASSWORD" }],
  },
  visible: ["app/**", "components/**"],
  image: `mcr.microsoft.com/playwright:v1.59.1-noble@sha256:${"a".repeat(64)}`, playwright: "1.59.1",
};
/** An earlier look made on another commit than the one the scenario's step is at. */
const OTHER = "0".repeat(40);
const LOCK = (version: string) => JSON.stringify({ packages: { "node_modules/@playwright/test": { version } } });
const PAGES = [{ address: "/support?q=soylent", name: "support", signIn: true }];
const TICKET = { id: "GL-7", title: "t", body: "", comments: [], labels: [], priority: 3 };

/** The shots a version gives for the support page: the pictures of its side. */
const shots = (side: "before" | "after", extra: Partial<Shot> = {}): Shot[] => [
  { page: "support", view: "desktop", png: fixture(`support-${side}`), failedHosts: [], offline: false, ...extra },
  { page: "support", view: "phone", png: fixture(`phone-${side}`), failedHosts: [], offline: false, ...extra },
];
const started = (side: Shot[]): Browsed => ({ started: true, reason: "", shots: side, notes: [] });
const failed = (reason: string): Browsed => ({ started: false, reason, shots: [], notes: [] });

interface Setup {
  changed?: { [path: string]: string };
  lock?: string;
  plan?: unknown;
  implement?: unknown;
  before?: Browsed | Error;
  after?: Browsed | Error;
  /** What the new version's tests did, one entry for each time they run; the old version's are `testsBefore`. */
  testsAfter?: TestRun[];
  testsBefore?: TestRun;
  /** The old version's workspace cannot be made, such as setup failing on it. */
  baseFails?: Error;
  /** The browse of this side never answers until the step's own budget ends it. */
  hangs?: "before" | "after";
  budgetMs?: number;
  /** The old version's workspace is still being made when the step's budget ends. */
  baseHangs?: boolean;
  /** What the old workspace waits for before it is made. */
  baseGate?: Promise<void>;
  earlier?: BrowserOutput | null;
  disposed?: string[];
  browser?: boolean;
  /** What the project's .env.e2e holds. */
  env?: string;
  settings?: Partial<BrowserSettings>;
}

async function scenario(setup: Setup = {}) {
  const dir = scratch("browse");
  const repo = join(dir, "repo");
  write(repo, { "package-lock.json": LOCK("1.59.1"), "app/page.tsx": "old\n", "docs/readme.md": "old\n" });
  git(dir, "init", "--quiet", "--initial-branch=main", repo);
  const base = commitAll(repo, "chore: base");
  write(repo, { "package-lock.json": setup.lock ?? LOCK("1.59.1"), ...(setup.changed ?? { "app/page.tsx": "new\n" }) });
  const head = commitAll(repo, "feat: change");

  const requests: { side: "before" | "after"; request: BrowseRequest }[] = [];
  const order: string[] = [];
  let testRuns = 0;
  const workspace = (side: "before" | "after", result: Browsed | Error): Workspace => ({
    dir: repo, repository: repo,
    run: async (command: string) => ({ exitCode: 0, output: command.includes(".env.e2e") ? (setup.env ?? "# fake\nTEST_AUTH_PASSWORD=e2e-test-password\n") : "" }),
    ...(setup.browser === false ? {} : {
      browse: async (request: BrowseRequest) => {
        requests.push({ side, request });
        order.push(side);
        if (setup.hangs === side) await new Promise((_, reject) => request.signal?.addEventListener("abort", () => reject(request.signal!.reason)));
        if (result instanceof Error) throw result;
        const tests = side === "before" ? setup.testsBefore : setup.testsAfter?.[testRuns++];
        return { ...result, ...(request.tests && tests && { tests }) };
      },
    }),
    dispose: async () => void order.push(`${side} gone`),
  } as unknown as Workspace);
  const artifacts = new Artifacts(dir);
  const run: BrowserRun = {
    runId: "r-1", settings: { ...SETTINGS, ...setup.settings, ...(setup.testsAfter && { tests: { run: "npx playwright test", report: { format: "junit" as const, path: "e2e.xml" } } }) }, ticket: TICKET, plan: setup.plan === undefined ? { pages: PAGES, points: ["The table shows a Tier column"] } : setup.plan,
    implement: setup.implement ?? null, baseCommit: base, head, repository: repo, artifacts, signal: new AbortController().signal, ...(setup.budgetMs && { budgetMs: setup.budgetMs }), earlier: setup.earlier && { ...setup.earlier, head: setup.earlier.head === OTHER ? OTHER : head },
    workspace: workspace("after", setup.after ?? started(shots("after"))),
    makeBase: async () => {
      if (setup.baseFails) throw setup.baseFails;
      if (setup.baseHangs) {
        await setup.baseGate;
        return { dispose: async () => void setup.disposed?.push("late base") } as unknown as Workspace;
      }
      return workspace("before", setup.before ?? started(shots("before")));
    },
  };
  const done = await runBrowser(run);
  const stored = () => (existsSync(join(dir, "runs", "r-1", "artifacts")) ? readdirSync(join(dir, "runs", "r-1", "artifacts")) : []);
  return { ...done, testRuns: () => testRuns, requests, order, artifacts, stored, dir };
}

test("a change to no visible path is one line, with no app started and no pictures", async () => {
  const run = await scenario({ changed: { "docs/readme.md": "new\n" } });
  assert.equal(run.output.outcome, "no-visible-change");
  assert.deepEqual([run.status, run.output.pictures, run.requests], ["succeeded", [], []]);
  assert.match(run.output.line, /^No visible change/);
});

test("visible files changed but the plan named no page: one line says so", async () => {
  const run = await scenario({ plan: { pages: [] } });
  assert.equal(run.output.outcome, "no-page");
  assert.match(run.output.line, /named no page/);
  assert.deepEqual(run.requests, []);
});

test("the old version is photographed and removed before the new one starts, and each page gives a desktop and a phone pair", async () => {
  const run = await scenario();
  assert.deepEqual(run.order, ["before", "before gone", "after"]);
  assert.equal(run.output.outcome, "verified");
  assert.deepEqual(run.output.pictures.map((p) => [p.page, p.view, p.state]), [["support", "desktop", "changed"], ["support", "phone", "changed"]]);
  const desktop = run.output.pictures[0]!;
  const [before, after] = await Promise.all([desktop.before!, desktop.after!].map(async (ref) => decode(await run.artifacts.readBytes("r-1", ref.artifact))!));
  // The first difference is at row 56 of a picture 175 rows tall: the crop keeps the picture from row 0 to 146, in the full width.
  assert.deepEqual([before.width, before.height, after.width, after.height], [960, 147, 960, 147]);
});

test("identical pictures are 'No visible difference' and nothing is kept", async () => {
  const run = await scenario({ after: started(shots("before")) });
  assert.equal(run.output.outcome, "verified");
  assert.deepEqual(run.output.pictures.map((p) => [p.state, p.caption]), [["same", "No visible difference"], ["same", "No visible difference"]]);
  assert.equal(run.output.line, "No visible difference.");
  assert.deepEqual(run.stored(), [], "no picture was kept");
});

test("a page that needs a sign-in is given the test account, read from the project's own file", async () => {
  const run = await scenario();
  const { request } = run.requests[0]!;
  assert.deepEqual(request.signIn, {
    at: "/login", submit: 'button:has-text("Sign in")',
    fields: [{ selector: 'input[name="email"]', value: "test@affinitybridge.com" }, { selector: 'input[name="password"]', value: "e2e-test-password" }],
  });
  assert.deepEqual(request.pages, PAGES);
});

test("a page that showed its offline state is captioned so", async () => {
  const run = await scenario({ after: started(shots("after", { offline: true, failedHosts: ["git.affinitybridge.com"] })) });
  assert.equal(run.output.pictures[0]!.caption, "An outside service was not reachable, so /support?q=soylent shows its offline state.");
});

test("an old version that does not start leaves the new pictures alone, with the reason", async () => {
  const run = await scenario({ before: failed("npm run sdk:build exited 1: no space left") });
  assert.equal(run.status, "succeeded");
  assert.equal(run.output.outcome, "base-failed");
  assert.deepEqual(run.output.pictures.map((p) => [p.view, p.state, p.before]), [["desktop", "after-only", undefined], ["phone", "after-only", undefined]]);
  assert.match(run.output.reason, /no space left/);
  assert.match(run.output.line, /old version did not start/);
});

test("an old version whose workspace cannot be made counts as one that does not start", async () => {
  const run = await scenario({ baseFails: new Error("docker: no space left on device") });
  assert.equal(run.output.outcome, "base-failed");
  assert.match(run.output.reason, /no space left on device/);
});

test("only the new version failing to start fails the step, for the fixer, with the app's own words", async () => {
  const run = await scenario({ after: failed("the app stopped with exit code 1: SyntaxError in app/page.tsx") });
  assert.equal(run.status, "failed");
  assert.deepEqual([run.output.outcome, run.output.broken, run.output.pictures], ["new-failed", true, []]);
  assert.match(run.output.reason, /SyntaxError in app\/page\.tsx/);
});

test("a fault of the browser on the new version is not the change's: not verified, with the true reason, never the fixer's", async () => {
  const run = await scenario({ after: new Error("docker run failed (125): no space left on device") });
  assert.deepEqual([run.status, run.output.outcome, run.output.broken], ["succeeded", "not-verified", false]);
  assert.match(run.output.reason, /no space left on device/);
  assert.deepEqual(run.output.pictures, []);
});

test("a fault of the browser on the old version is not an old version that did not start", async () => {
  const run = await scenario({ before: new Error("docker run failed (125): no space left on device") });
  assert.deepEqual([run.output.outcome, run.order.includes("after")], ["not-verified", false]);
});

test("a step that outlasts its own budget ends as not verified, with the old app's workspace removed", async () => {
  const run = await scenario({ hangs: "after", budgetMs: 150 });
  assert.deepEqual([run.status, run.output.outcome, run.output.broken], ["succeeded", "not-verified", false]);
  assert.match(run.output.line, /ran out of its time/);
  assert.ok(run.order.includes("before gone"));
});

test("an old version still being made when the budget ends ends the step as not verified, and the workspace that arrives late is removed", { timeout: 5_000 }, async () => {
  const disposed: string[] = [];
  let release!: () => void;
  const baseGate = new Promise<void>((resolve) => (release = resolve));
  const run = await scenario({ baseHangs: true, baseGate, budgetMs: 100, disposed });
  assert.deepEqual([run.status, run.output.outcome], ["succeeded", "not-verified"]);
  assert.match(run.output.line, /ran out of its time/);
  assert.deepEqual(run.requests, [], "no app was started");
  release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(disposed, ["late base"]);
});

test("a second look at the commit the first look saw is that look again, and at another commit is a new look", async () => {
  const first = await scenario();
  const same = await scenario({ earlier: first.output });
  assert.deepEqual([same.requests.length, same.output.outcome, same.output.pictures.length], [0, "verified", 2]);
  // Each scenario commits in its own repository, so only the commit id may differ.
  assert.deepEqual({ ...same.output, head: null }, { ...first.output, head: null });
  const other = await scenario({ earlier: { ...first.output, head: OTHER } });
  assert.equal(other.requests.length, 2);
});

test("when neither version starts the run is delivered, saying it was not verified in a browser", async () => {
  const run = await scenario({ before: failed("old: port in use"), after: failed("new: port in use") });
  assert.equal(run.status, "succeeded");
  assert.equal(run.output.outcome, "not-verified");
  assert.match(run.output.line, /^Not verified in a browser: neither/);
  assert.match(run.output.reason, /old: old: port in use\nnew: new: port in use/);
});

test("a browser of another version than the lockfile's, or none at all, is not verified rather than wrong", async () => {
  const other = await scenario({ lock: LOCK("1.58.2") });
  assert.equal(other.output.outcome, "not-verified");
  assert.match(other.output.reason, /locks Playwright 1\.58\.2 and the browser is 1\.59\.1/);
  assert.deepEqual(other.requests, []);
  const none = await scenario({ browser: false });
  assert.match(none.output.line, /this run has no browser/);
});

// Intent: FOUN-48 piece 3 - Seymour has no browser tests and so no Playwright in its lockfile; Foundry's own version is
// used and the lockfile is not compared, where Registry's must match.
test("a project with no Playwright of its own is photographed with Foundry's version, whatever its lockfile holds", async () => {
  const run = await scenario({ lock: LOCK("1.58.2"), settings: { foundryPlaywright: true } });
  assert.equal(run.output.outcome, "verified", run.output.reason);
  assert.equal(run.requests.length, 2);
  const none = await scenario({ lock: "{}", settings: { foundryPlaywright: true } });
  assert.equal(none.output.outcome, "verified");
});

// Intent: the rename to Conveyor - settings stored under the new name are read as the old ones are.
test("the setting under the product's new name leaves the lockfile uncompared too", async () => {
  const run = await scenario({ lock: LOCK("1.58.2"), settings: { conveyorPlaywright: true } });
  assert.equal(run.output.outcome, "verified", run.output.reason);
});

test("a file that is not a PNG is left out with a note, and the rest is delivered", async () => {
  const run = await scenario({ after: started([...shots("after").slice(0, 1), { ...shots("after")[1]!, png: Buffer.from("<html>not a picture</html>".repeat(5)) }]) });
  assert.deepEqual(run.output.pictures.map((p) => p.view), ["desktop"]);
  assert.equal(run.status, "succeeded");
  assert.ok(run.output.notes.some((n) => /phone: the new version gave no picture|not a PNG/.test(n)), run.output.notes.join("|"));
});

test("when the test sign-in cannot be read, the pages that need it are left out and the others are still photographed", async () => {
  const run = await scenario({ env: "OTHER=1\n", plan: { pages: [{ address: "/a", name: "a", signIn: true }, { address: "/support", name: "support" }] } });
  assert.deepEqual(run.requests[0]!.request.pages.map((p) => p.name), ["support"]);
  assert.equal(run.requests[0]!.request.signIn, null);
  assert.ok(run.output.notes.some((n) => /test sign-in could not be read/.test(n)));
});

test("pages: at most 4, only paths below the app, the implementer corrects them and never the points", () => {
  const six = Array.from({ length: 6 }, (_, n) => ({ address: `/p${n}`, name: `Page ${n}` }));
  assert.deepEqual(pagesOf({ pages: six }, null).map((p) => p.address), ["/p0", "/p1", "/p2", "/p3"]);
  const plan = { points: ["a"], pages: [{ address: "https://evil.example/x", name: "x" }, { address: "//evil.example/y", name: "y" }, { address: "/ok", name: "Ok Page", signIn: true }] };
  assert.deepEqual(pagesOf(plan, null), [{ name: "ok-page", address: "/ok", signIn: true }]);
  assert.deepEqual(pagesOf(plan, { pages: [{ address: "/fixed", name: "fixed" }], points: ["rewritten"] }), [{ name: "fixed", address: "/fixed", signIn: false }]);
  assert.deepEqual(pagesOf({ pages: [] }, { pages: [] }, [{ address: "/first-run", name: "first" }]).map((p) => p.address), ["/first-run"]);
  assert.deepEqual(pagesOf({ pages: [{ address: "/a", name: "same" }, { address: "/b", name: "same" }] }, null).map((p) => p.name), ["same", "same-2"]);
});

test("a .env file is read as KEY=value lines", () => {
  assert.deepEqual(parseEnvFile("# comment\nA=1\nexport B='two words'\n\nC=\"3\"\n  D = x\n"), { A: "1", B: "two words", C: "3" });
});

test("a reason keeps the words that say how the app ended, though its log is long", async () => {
  const log = "x".repeat(1500);
  const run = await scenario({ after: failed(`the app stopped with exit code 137: ${log}`) });
  assert.match(run.output.reason, /^the app stopped with exit code 137:/);
  assert.ok(run.output.reason.length < 1700);
  assert.ok(run.output.reason.endsWith("x".repeat(100)));
});

test("a look that found the new version broken is made again at the same commit", async () => {
  const first = await scenario({ after: failed("the app stopped with exit code 1") });
  assert.equal(first.output.broken, true);
  const again = await scenario({ earlier: first.output });
  assert.deepEqual([again.requests.length, again.output.outcome], [2, "verified"]);
});

// Intent: FOUN-58 - a lost browser connection is told apart from a test the change broke, and spends no fix round. The names
// and messages are the Registry's, as its tests gave them when the browser server ran out of processes.
const CONNECT = "browserType.connect: Target page, context or browser has been closed";
const NEW_PAGE = "browserContext.newPage: Browser closed";
const TIMEOUT = "Test timeout of 30000ms exceeded.";
const BROKEN = "expect(locator).toBeVisible() failed";
const REFUSED = "the browser server reached its limit of processes, and 29 were refused";
const CHANGELOG = "t09-changelog-196.spec.ts > T09-03: changelog";
const SEARCH = "t12-search-45.spec.ts > T12-03: search";
/** A run of the Registry's two tests, through the report file as Playwright writes it. */
const ran = (messages: { [id: string]: string }, lost?: string): TestRun => ({
  exitCode: Object.keys(messages).length ? 1 : 0, output: "", ...(lost && { lost }),
  report: parseJunit(`<testsuites>${[CHANGELOG, SEARCH].map((id) => {
    const [file, name] = id.split(" > ");
    return `<testcase classname="${file}" name="${name}">${messages[id] ? `<failure message="${messages[id]}" type="FAILURE"></failure>` : ""}</testcase>`;
  }).join("")}</testsuites>`),
});

test("a test that loses its browser twice and then passes is charged to no one, and the fixer is not called", async () => {
  const run = await scenario({ testsBefore: ran({}), testsAfter: [ran({ [SEARCH]: CONNECT }), ran({ [SEARCH]: NEW_PAGE }), ran({})] });
  assert.deepEqual([run.status, run.output.broken, run.output.tests!.failing, run.output.tests!.lost], ["succeeded", false, [], undefined]);
  assert.equal(run.testRuns(), 3);
});

test("a test that never gets a browser is named as not judged after 3 runs, not as failing", async () => {
  const run = await scenario({ testsBefore: ran({}), testsAfter: [ran({ [SEARCH]: CONNECT }), ran({ [SEARCH]: CONNECT }), ran({ [SEARCH]: CONNECT }), ran({})] });
  assert.deepEqual([run.status, run.output.tests!.failing, run.output.tests!.lost], ["succeeded", [], [SEARCH]]);
  assert.equal(run.testRuns(), 3);
});

test("a test the change broke is charged beside one that lost its browser, and when one of its own runs was lost", async () => {
  const run = await scenario({ testsBefore: ran({}), testsAfter: [ran({ [CHANGELOG]: BROKEN, [SEARCH]: CONNECT }), ran({ [CHANGELOG]: CONNECT }), ran({ [CHANGELOG]: BROKEN })] });
  assert.deepEqual([run.status, run.output.tests!.failing], ["failed", [{ test: CHANGELOG, message: BROKEN }]]);
  assert.equal(run.output.tests!.lost, undefined);
});

test("a page the app closes under a test, on both runs, is the change's", async () => {
  const closed = "locator.click: Target page, context or browser has been closed";
  const run = await scenario({ testsBefore: ran({}), testsAfter: [ran({ [SEARCH]: closed }), ran({ [SEARCH]: closed })] });
  assert.deepEqual([run.status, run.output.tests!.failing.map((f) => f.test)], ["failed", [SEARCH]]);
});

test("in a run whose browser server was short of processes a timeout is not the change's either, with the reason noted", async () => {
  const run = await scenario({ testsBefore: ran({}), testsAfter: [ran({ [CHANGELOG]: TIMEOUT }, REFUSED), ran({ [CHANGELOG]: TIMEOUT }, REFUSED), ran({ [CHANGELOG]: TIMEOUT }, REFUSED)] });
  assert.deepEqual([run.status, run.output.tests!.failing, run.output.tests!.lost], ["succeeded", [], [CHANGELOG]]);
  assert.ok(run.output.notes.some((n) => n.includes(REFUSED)), run.output.notes.join("|"));
});

test("a browser server that never starts charges nothing, and a fresh one's answer is taken", async () => {
  const none: TestRun = { exitCode: 127, output: "the browser server did not answer", report: null, lost: "the browser server did not answer" };
  const never = await scenario({ testsBefore: ran({}), testsAfter: [none, none, none] });
  assert.deepEqual([never.status, never.output.tests!.failing, never.output.tests!.lost?.length], ["succeeded", [], 1]);
  const later = await scenario({ testsBefore: ran({}), testsAfter: [none, ran({ [SEARCH]: BROKEN }), ran({ [SEARCH]: BROKEN })] });
  assert.deepEqual([later.status, later.output.tests!.failing.map((f) => f.test)], ["failed", [SEARCH]]);
});

test("a test that only lost its browser on the old version is not excused as an old failure: it is named as not judged", async () => {
  const run = await scenario({ testsBefore: ran({ [CHANGELOG]: BROKEN, [SEARCH]: CONNECT }), testsAfter: [ran({ [CHANGELOG]: BROKEN, [SEARCH]: BROKEN })] });
  assert.deepEqual([run.status, run.output.tests!.preexisting, run.output.tests!.lost], ["succeeded", [CHANGELOG], [SEARCH]]);
});
