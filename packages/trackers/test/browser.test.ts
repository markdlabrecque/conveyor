// Intent: FOUN-48 piece 1 - on a played GitLab and a played model, a change that shows in the app is photographed
// between verify and review, the pair is uploaded and shown in a short "Before and after" section of the merge
// request, a new version that does not start goes to the fixer for 2 rounds, a rework is photographed again, a revision
// posts fresh pictures compared with the original base, and replay calls no model. The factory, engine, git, gates,
// tracker client and upload are real; the model and the host are played, and the app and its browser are a stand-in
// (their own journeys are packages/sandbox/test/browser.journey.ts and registry-browser.journey.ts).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { LocalExecutor, replay, type BrowseRequest, type Browsed, type Executor, type Workspace } from "@foundry/kernel";
import { played } from "./harness.ts";
import { BROKEN, FIXED, REVISED, commitAll, git, write } from "./support.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const fixture = (name: string) => readFileSync(new URL(`../../kernel/test/fixtures/browser/${name}.png`, import.meta.url));
const DIGEST = `mcr.microsoft.com/playwright:v1.59.1-noble@sha256:${"b0ab6f3c".repeat(8)}`;
const SETTINGS = `browser: { start: "node app.js", port: 3000, ready: "/", visible: ["src/**"], image: ${JSON.stringify(DIGEST)}, playwright: "1.59.1" },`;
const PAGES = [{ address: "/support", name: "support", signIn: false }];

/** The old version shows the support lookup as merge request 289 first drew it; the new one as it ends; a file marks one that will not start. */
class Browsers implements Executor {
  readonly requests: BrowseRequest[] = [];
  readonly started: string[] = [];
  /** The commit each old-version workspace was made on. */
  readonly bases: string[] = [];
  /** Which picture the new version shows on its nth look, when it is not always the finished one. */
  looks: (nth: number) => "before" | "after" = () => "after";
  readonly #local = new LocalExecutor();
  readonly newVersion: (source: string, nth: number) => boolean;
  readonly oldVersion: boolean;
  constructor(newVersion: (source: string, nth: number) => boolean = () => true, oldVersion = true) {
    this.newVersion = newVersion;
    this.oldVersion = oldVersion;
  }
  async prepare(run: Parameters<Executor["prepare"]>[0]): Promise<Workspace> {
    const workspace = await this.#local.prepare(run);
    const old = run.runId.endsWith("-before");
    if (old) this.bases.push(run.baseCommit);
    return new Proxy(workspace, {
      get: (target, key) => {
        if (key === "browse") {
          return async (request: BrowseRequest): Promise<Browsed> => {
            this.requests.push(request);
            const source = readFileSync(join(workspace.dir, "src/slug.js"), "utf8");
            const ok = old ? this.oldVersion : this.newVersion(source, this.started.filter((s) => s.startsWith("new")).length + 1);
            this.started.push(`${old ? "old" : "new"}:${ok}`);
            const nth = this.started.filter((s) => s.startsWith("new")).length;
            const side = old ? "before" : this.looks(nth);
            if (!ok) return { started: false, reason: "the app exited with code 1", shots: [], notes: [] };
            return {
              started: true, reason: "", notes: [],
              shots: request.pages.flatMap((page) => (["desktop", "phone"] as const).map((view) => ({
                page: page.name, view, status: 200, failedHosts: [], offline: false,
                png: fixture(`${view === "desktop" ? "support" : "phone"}-${side}`),
              }))),
            };
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}

/** A sample repository that holds a lockfile with the Playwright the project settings name, and a factory that runs the browser workflow. */
const prepared = (made: { repo: string; factory: string }) => {
  write(made.repo, { "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/@playwright/test": { version: "1.59.1" } } }) });
  commitAll(made.repo, "chore: lock Playwright");
  const file = join(made.factory, "factory/projects/pilot.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace('workflow: "ticket-to-merge-request",', 'workflow: "ticket-to-merge-request-browser",'));
  commitAll(made.factory, "chore: browser workflow");
};

async function delivered(browsers: Browsers, play: Parameters<typeof played>[1] = {}, settings = SETTINGS) {
  const t = await played("gitlab", { points: ["A support person finds a user by email"], pages: PAGES, ...play }, ["alice"], undefined, settings, undefined, { executor: browsers, repo: prepared });
  const run = t.start();
  await run.tick();
  return { t, run };
}
const stepOrder = async (run: { events: () => Promise<{ type: string; step?: string | null }[]> }) =>
  (await run.events()).filter((e) => e.type === "step.started").map((e) => e.step as string);

describe("the browser step on a played GitLab", () => {
  test("the plan comment shows points and pages; the merge request shows the pair; replay calls no model", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers);
    const plan = t.ours().at(-1)!;
    assert.match(plan, /Acceptance points: .*A support person finds a user by email/);
    assert.match(plan, /Pages to look at in a browser: .*\/support/);
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();

    const [first] = await run.runs();
    assert.equal(first!.state, "delivered");
    const order = await stepOrder(run);
    assert.ok(order.indexOf("verify") < order.indexOf("browse") && order.indexOf("browse") < order.indexOf("review"), order.join(" "));
    assert.deepEqual(browsers.started, ["old:true", "new:true"], "one app at a time, the old one first, and not again when the review changed nothing");
    assert.deepEqual(t.hosted.refusals ?? [], []);

    const description: string = t.hosted.merges[0].description;
    assert.match(description, /\*\*Before and after\*\*/);
    assert.ok(description.indexOf("**Before and after**") < description.indexOf("<details><summary>For agents</summary>"));
    assert.match(description, /<details open><summary>Desktop, 1280 px wide<\/summary>[\s\S]*!\[Before\]\(.*\/uploads\/[0-9a-f]{32}\/[^)]*desktop-before\.png\)/);
    assert.match(description, /<details><summary>Phone, 390 px wide<\/summary>/);
    assert.equal(t.hosted.uploads.size, 4);
    for (const file of t.hosted.uploads.values()) assert.deepEqual([...file.bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    const calls = t.model.calls.length;
    assert.deepEqual((await replay(run.engine, first!.runId)).difference, null);
    assert.equal(t.model.calls.length, calls, "replay called the model");
  });

  test("the implementer's pages replace the planner's", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers, { implementPages: [{ address: "/support/lookup", name: "lookup", signIn: false }] });
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.deepEqual(browsers.requests[0]!.pages.map((p) => p.address), ["/support/lookup"]);
    assert.match(t.hosted.merges[0].description, /\/support\/lookup/);
  });

  test("a new version that does not start goes to the fixer for 2 rounds, then to a person", async () => {
    const browsers = new Browsers(() => false);
    const { t, run } = await delivered(browsers);
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "needs_person");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 2);
    assert.ok(!(await stepOrder(run)).includes("review"), "a broken app is not reviewed");
    assert.equal(t.pulls(), 0);
  });

  test("a fixer's round that makes the app start continues to review and delivery", async () => {
    const browsers = new Browsers((source) => source === FIXED);
    const { t, run } = await delivered(browsers, { writes: [BROKEN, FIXED] });
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 1);
    assert.match(t.hosted.merges[0].description, /\*\*Before and after\*\*/);
  });

  test("a rework after review is photographed again, and the pictures of the reworked code are the ones delivered", async () => {
    const browsers = new Browsers();
    // The first look shows nothing different; only the look after the rework shows the change.
    browsers.looks = (nth) => (nth === 1 ? "before" : "after");
    const { t, run } = await delivered(browsers, { blocking: [["The slug is not trimmed."]], writes: [FIXED, REVISED] });
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.deepEqual(browsers.started, ["old:true", "new:true", "old:true", "new:true"], "the step ran again after the rework");
    const description: string = t.hosted.merges[0].description;
    assert.doesNotMatch(description, /No visible difference/);
    assert.match(description, /!\[After\]\(/);
    assert.equal(t.hosted.uploads.size, 4);
  });

  test("a new version that does not start after a rework goes to the fixer for 2 rounds, then to a person", async () => {
    const browsers = new Browsers((_, nth) => nth === 1);
    const { t, run } = await delivered(browsers, { blocking: [["The slug is not trimmed."]], writes: [FIXED, REVISED] });
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "needs_person");
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 3, "the rework, then 2 rounds for the app that did not start");
    assert.equal(t.pulls(), 0);
  });

  test("a change to no visible file is not photographed and the delivery says so in one line", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers, {}, SETTINGS.replace('["src/**"]', '["app/**"]'));
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.deepEqual(browsers.started, []);
    assert.equal(t.hosted.uploads.size, 0);
    assert.doesNotMatch(t.hosted.merges[0].description, /Before and after/);
    assert.match(t.hosted.merges[0].description, /Browser: .*(nothing|No file)/i);
  });

  test("an app that starts in neither version is not verified, and the change is delivered with one line", async () => {
    const browsers = new Browsers(() => false, false);
    const { t, run } = await delivered(browsers);
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    assert.equal((await run.runs())[0]!.state, "delivered");
    assert.match(t.hosted.merges[0].description, /Browser: Not verified in a browser: neither the old nor the new version started\./);
    assert.equal(t.model.calls.filter((c) => c.agent === "fixer").length, 0);
  });

  test("a revision posts fresh pictures, compared with the original base", async () => {
    const browsers = new Browsers();
    const { t, run } = await delivered(browsers);
    t.say("alice", `/foundry approve ${t.plan()}`);
    await run.tick();
    const originalBase = git(t.made.repo, "rev-parse", "main");
    const before = t.hosted.uploads.size;
    t.say("alice", "/foundry revise Treat underscores as separators too.");
    await run.tick();
    const revision = (await run.runs()).find((r) => r.workflow.startsWith("revise"))!;
    assert.equal(revision.workflow, "revise-merge-request-browser");
    assert.equal(revision.state, "delivered");
    assert.equal(t.hosted.git("show", `${t.branch}:src/slug.js`), REVISED.trim());
    assert.equal(t.hosted.uploads.size, before + 4);
    assert.match(t.ours().at(-1)!, /Before and after/);
    assert.match(t.ours().at(-1)!, /!\[After\]\(.*\/uploads\//);
    assert.equal(browsers.bases.at(-1), originalBase, "the old pictures came from the commit the change request was first made on");
    assert.notEqual(browsers.bases.at(-1), t.head(t.branch), "not from the branch's own tip");
  });
});
