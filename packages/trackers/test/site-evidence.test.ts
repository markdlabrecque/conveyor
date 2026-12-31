// Intent: CNV-138 - the ticket's end comment of a security update carries its proof, pass or fail: the verdict and its
// reasons, every page with its result, before and after pictures of each differing page uploaded to the ticket's GitLab
// project, and what the update applied, upgraded, left pending, left outside the constraints, could not check, and
// which hosts did not load. A picture that fails to upload is named and the verdict stands; a long comment goes on in
// numbered further comments; posting the same run again adds nothing. Hand-made events; GitLab is played.
// CNV-139 - the patches and constraints a repair changed are listed with why.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Event, RunRow } from "@conveyor/kernel";
import { GitLabTickets, postSiteEvidence } from "@conveyor/trackers";
import { standIn } from "./gitlab-stand-in.ts";
import { siteEvidence } from "../src/site-evidence.ts";

const TICKETS = "team/retainers";
const png = (name: string) => readFileSync(new URL(`../../kernel/test/fixtures/browser/${name}.png`, import.meta.url));
/** Artifacts by name: two slices of each side of 01-news, one of 00-home. */
const files = new Map([
  ["home-b", png("support-before")], ["home-a", png("support-before")],
  ["news-b1", png("phone-before")], ["news-b2", png("support-before")], ["news-a1", png("phone-after")], ["news-a2", png("support-after")],
]);
const read = async (artifact: string) => files.get(artifact) ?? Promise.reject(new Error(`no artifact ${artifact}`));
const slice = (artifact: string, top = 0) => ({ artifact, top, width: 390, height: 800 });
const token = `ghp_${"a1B2".repeat(9)}`;

const servers: Awaited<ReturnType<typeof standIn>>[] = [];
after(async () => void (await Promise.all(servers.map((s) => s.close()))));

const runId = "r-site-9f8e7d";
const finished = (step: string, kind: string, status: string, output: object) =>
  ({ type: "step.finished", step, payload: { visit: 1, final: true, kind, status, output } }) as Partial<Event>;
const update = {
  updated: [{ name: "akismet", kind: "plugin", from: "5.0", to: "5.3", via: "wp" }],
  raised: [], failed: [], skippedThemes: [],
  databaseUpgrades: [{ name: "wordpress", ok: true, output: "Success" }],
  pending: [] as object[],
  availableNotApplied: [{ name: "woocommerce", version: "8.0.1", latest: "9.2.0" }],
  unchecked: ["premium-forms (no update source)"],
};
const page = (name: string, path: string, pictures: object[], hosts: string[], phpErrors: string[] = []) => ({ name, path, status: 200, phpErrors, hosts, pictures });
const beforeCapture = { pages: [page("00-home", "/", [slice("home-b")], ["fonts.example.net"]), page("01-news", "/news", [slice("news-b1"), slice("news-b2", 800)], [])], notes: [] };
const afterCapture = {
  pages: [page("00-home", "/", [slice("home-a")], ["cdn.example.org"]), page("01-news", "/news", [slice("news-a1"), slice("news-a2", 800)], [], ["Warning: x in /var/www/a.php on line 3"])],
  notes: [], compared: "before", changed: ["01-news"], differs: true,
  pairs: [{ name: "00-home", path: "/", differs: false, reasons: [] }, { name: "01-news", path: "/news", differs: true, reasons: ["picture 1 differs"] }],
};

function events(passed: boolean): Event[] {
  const judge = { pages: [{ name: "01-news", verdict: passed ? "same" : "material", reason: passed ? "Only the date changed." : `The footer is gone. ${token}` }] };
  const verdict = passed ? { passed: true, pages: [], pending: [] }
    : { passed: false, pages: [{ name: "01-news", reason: `The footer is gone. ${token}` }], pending: [{ name: "seo", version: "1.0", offered: "1.1", reason: "still offered after the update" }] };
  const upd = passed ? update : { ...update, pending: [{ name: "seo", kind: "plugin", version: "1.0", offered: "1.1", reason: "still offered after the update" }] };
  const end = passed
    ? [finished("risk", "agent", "succeeded", { items: [] }), finished("deliver", "deliver", "succeeded", { url: "https://gitlab.test/sites/alpha/-/merge_requests/4", branch: "conveyor/wpa-7" }),
      { type: "run.finished", payload: { state: "delivered", reason: null } }]
    : [{ type: "run.finished", payload: { state: "needs_person", reason: 'stopped at "verdict": the update did not pass', stopped: { step: "verdict", output: verdict } } }];
  return [
    { type: "run.manifest", payload: { manifest: { project: "wpa", ticket: { id: "WPA-7", title: "Security update" } } } },
    finished("check", "site-check", "succeeded", { installed: true, offered: [], nothing: false }),
    finished("before", "capture", "succeeded", beforeCapture),
    finished("update", "site-update", "succeeded", upd),
    finished("after", "capture", "succeeded", afterCapture),
    finished("judge", "agent", "succeeded", judge),
    finished("verdict", "site-verdict", passed ? "succeeded" : "failed", verdict),
    ...end,
  ].map((e, i) => ({ runId, seq: i + 1, at: i + 1, step: null, attempt: null, payload: {}, ...e }) as Event);
}

async function setup() {
  const gitlab = await standIn(mkdtempSync(join(tmpdir(), "site-evidence-")), [TICKETS]);
  servers.push(gitlab);
  const issue = gitlab.issue(7, "Security update", "Repo: sites/alpha", ["conveyor:running"], TICKETS);
  const source = new GitLabTickets({ ...gitlab.options, repository: "sites/alpha", ticketRepository: TICKETS, prefix: "WPA" });
  const uploads = gitlab.project(TICKETS).uploads;
  const post = (passed: boolean, more: { limit?: number } = {}) => postSiteEvidence({
    source, upload: source, ticket: "WPA-7", run: { runId, state: passed ? "delivered" : "needs_person", workflow: "security-update" } as RunRow,
    events: events(passed), read, key: runId, noun: "merge request", ...more,
  });
  const images = (text: string) => [...text.matchAll(/!\[[^\]]*\]\((\/uploads\/[^)]+)\)/g)].map((m) => m[1]!);
  return { gitlab, issue, uploads, post, images };
}

const SECTIONS = ["**Verdict:", "**Pages**", "**Before and after**", "**Updates applied**", "**Repairs**", "**Database upgrades**", "**Pending**", "**Outside constraints**", "**Could not be checked**", "**Hosts that did not load**"];

test("a pass: one note with the merge request, every page, the pictures of the differing page and what the update did", async () => {
  const { issue, uploads, post, images } = await setup();
  await post(true);
  assert.equal(issue.notes.length, 1);
  const body = issue.notes[0]!.body;
  assert.match(body, /^Conveyor opened a merge request: https:\/\/gitlab\.test\/sites\/alpha\/-\/merge_requests\/4\n/);
  assert.match(body, /\*\*Verdict: Passed\*\*/);
  assert.match(body, /- 00-home \(`\/`\): same; status 200/);
  assert.match(body, /- 01-news \(`\/news`\): differs, picture 1 differs; judge: same, Only the date changed\.; status 200; PHP errors: Warning: x in/);
  assert.equal(images(body).length, 4, "two slices, before and after");
  for (const url of images(body)) assert.ok(uploads.has(url), `${url} is in the ticket project's uploads`);
  assert.deepEqual([...uploads.values()].map((u) => u.name), ["WPA-7-r-site-9f8e7d-01-news-before-1.png", "WPA-7-r-site-9f8e7d-01-news-before-2.png", "WPA-7-r-site-9f8e7d-01-news-after-1.png", "WPA-7-r-site-9f8e7d-01-news-after-2.png"]);
  let at = 0;
  for (const s of SECTIONS) { const i = body.indexOf(s); assert.ok(i > at, `${s} in order`); at = i; }
  assert.match(body, /- akismet: 5\.0 → 5\.3 \(wp\)/);
  assert.match(body, /- wordpress: ok\n\nReverting the files does not undo database upgrades\./);
  assert.match(body, /\*\*Pending\*\*\n\n- None\./);
  assert.match(body, /- woocommerce: 8\.0\.1, 9\.2\.0 available/);
  assert.match(body, /- premium-forms \(no update source\)/);
  assert.match(body, /- 00-home: fonts\.example\.net, cdn\.example\.org/);
  assert.match(body, /<details><summary>For agents<\/summary>/);
});

test("a fail: the failing page and pending item lead, the pictures show, and no secret is posted", async () => {
  const { issue, uploads, post, images } = await setup();
  await post(false);
  assert.equal(issue.notes.length, 1);
  const body = issue.notes[0]!.body;
  assert.match(body, /^Conveyor stopped and needs a person\. Nothing was delivered\.\n\n\*\*Verdict: Failed\*\*\n\n- 01-news: The footer is gone\. \[redacted[^\]]*\]\n- seo: 1\.0 → 1\.1, still offered after the update\n/);
  assert.equal(body.match(/- 01-news: The footer is gone/g)?.length, 1, "the failing page is listed once");
  assert.match(body, /\*\*Pending\*\*\n\n- seo: 1\.0 → 1\.1, still offered after the update/);
  assert.equal(images(body).length, 4);
  for (const url of images(body)) assert.ok(uploads.has(url));
  assert.doesNotMatch(body, /ghp_/);
});

test("a picture that fails to upload is named, the others show, and the verdict stands", async () => {
  const { gitlab, issue, uploads, post, images } = await setup();
  gitlab.state.refuseUpload = /01-news-after-2/;
  await post(false);
  const body = issue.notes[0]!.body;
  assert.match(body, /\*\*Verdict: Failed\*\*\n\n- 01-news: The footer is gone/);
  assert.match(body, /\| !\[01-news before 2\]\(\/uploads\/[^)]+\) \| the after picture 2 was not posted \|/);
  assert.match(body, /- The after picture 2 of 01-news was not posted: GitLab POST team\/retainers\/uploads: 500/);
  assert.equal(images(body).length, 3);
  assert.equal(uploads.size, 3);
});

test("a long comment goes on in numbered notes, each within the limit, with every section and picture in order", async () => {
  const { issue, post, images } = await setup();
  const limit = 900;
  await post(true, { limit });
  const n = issue.notes.length;
  assert.ok(n > 2, `${n} notes`);
  issue.notes.forEach((note, i) => {
    assert.ok(note.body.length <= limit, `note ${i + 1} is ${note.body.length} long`);
    if (i > 0) assert.ok(note.body.startsWith(`Continued (${i + 1} of ${n})\n\n`), note.body.slice(0, 40));
    // No table and no <details> block is cut between notes.
    assert.equal(note.body.match(/<details/g)?.length ?? 0, note.body.match(/<\/details>/g)?.length ?? 0);
  });
  assert.ok(issue.notes.at(-1)!.body.includes(`comment: ${runId}:part-${n}`));
  const all = issue.notes.map((note) => note.body).join("\n");
  let at = 0;
  for (const s of SECTIONS) { const i = all.indexOf(s); assert.ok(i > at, `${s} in order`); at = i; }
  assert.deepEqual(images(all).length, 4);
  assert.match(issue.notes[0]!.body, /^Conveyor opened a merge request/);
});

test("posting the same run again adds no note and uploads nothing", async () => {
  const { issue, uploads, post } = await setup();
  await post(false, { limit: 900 });
  const [notes, files] = [issue.notes.length, uploads.size];
  await post(false, { limit: 900 });
  await post(false);
  assert.equal(issue.notes.length, notes);
  assert.equal(uploads.size, files);
});

test("the repairs are listed with why, and read None. when there were none", () => {
  assert.match(siteEvidence(events(true)).join("\n"), /\*\*Repairs\*\*\n\n- None\./);
  const repairs = [{ kind: "patch-removed", name: "shop: fix cart rounding", from: "patches/shop-cart.patch", to: "", why: "The fix is in shop 2.9.1." }];
  const repaired = events(true).map((e) => e.step === "update" ? { ...e, payload: { ...e.payload, output: { ...update, repairs, repairFiles: ["composer.json"] } } } : e);
  const text = siteEvidence(repaired).join("\n");
  assert.match(text, /\*\*Repairs\*\*\n\n- patch-removed shop: fix cart rounding: patches\/shop-cart\.patch → , The fix is in shop 2\.9\.1\.\n\nFiles the repair changed: composer\.json/);
});
