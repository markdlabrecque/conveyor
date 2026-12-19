// Hidden check, written from the ticket "Stronger data scent for missing GitLab information". The ticket's acceptance:
// a workspace page with no GitLab project says so near the top, says which sections are hidden because of it and where to
// add the project, and says the system is not broken; a workspace that has a project but no snapshot yet is not told its
// project is missing; a workspace with its snapshot is unchanged; the client page marks a workspace with no GitLab project.
//
// The check runs the real application on the repository's own seed data, signs in with the test password the way a person
// does, reads the pages as HTML, and judges them by what a reader sees. It names no component or function of the change.
// The workspaces are the seed's: globex-microsite has no repository, globex-portal has a GitLab one and no snapshot,
// umbrella-site has one and a snapshot.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { after, before, test } from "node:test";

const PORT = 3187;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = "hidden-check-password";
const env = {
  ...process.env, DATA_BACKEND: "local-git", DATA_LOCAL_PATH: "./.data-local-e2e", NEXTAUTH_SECRET: "hidden-check-secret",
  NEXTAUTH_URL: BASE, AUTH_TRUST_HOST: "true", GOOGLE_CLIENT_ID: "fake.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "fake",
  TEST_AUTH_PASSWORD: PASSWORD, REGISTRY_API_KEY: "fake-key", E2E_FAKE_GITLAB: "1", NEXT_TELEMETRY_DISABLED: "1", PORT: String(PORT),
};

let server;
let cookie = "";
let log = "";

const text = (html) => html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<style[\s\S]*?<\/style>/g, " ")
  .replace(/<[^>]+>/g, "\n").replace(/&amp;/g, "&").replace(/&#x27;|&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&rsquo;|&#8217;/g, "'").replace(/\s+/g, " ");
const headings = (html) => new Set([...html.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/g)].map((m) => text(m[1]).trim().toLowerCase()).filter(Boolean));
// No `g` flag: a global pattern keeps its position between assertions and skips earlier matches.
const GITLAB = "gitlab(?: (?:project|repo\\w*|information|info|link|url|data|connection))?";
const ABSENT = "(?:is |are |was |has )?(?:missing|not (?:yet )?(?:been )?(?:set|added|linked|recorded|connected|configured|available|found)|isn't (?:set|linked|connected|recorded))";
// The absence is said right beside GitLab, so that the page's other "Not set" and "Missing" labels do not match.
const MISSING = new RegExp(`\\b(?:no|missing|without|not (?:connected|linked) to)\\s+(?:a |the |any )?${GITLAB}|${GITLAB}\\s+(?:\\w+\\s+)?${ABSENT}`, "i");
// The ticket's "the system is not broken", said directly or as the reason the sections are not there.
const NOT_BROKEN = /nothing is broken|not broken|isn't broken|nothing is wrong|not an error|no error|working as (?:expected|intended|designed)|nothing to fix|(?:hidden|not shown|not displayed|left out|unavailable)[^.]{0,30}because|because[^.]{0,80}gitlab/i;
const WAITING = /\bwait(?:ing)?\b|\bpending\b/i;

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    try { return await fn(); } catch (error) {
      if (Date.now() > end) throw new Error(`${what}: ${error.message}\n${log.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

const keep = (response) => {
  const jar = new Map(cookie.split("; ").filter(Boolean).map((c) => c.split(/=(.*)/s).slice(0, 2)));
  for (const line of response.headers.getSetCookie()) { const [pair] = line.split(";"); const [k, v] = pair.split(/=(.*)/s); jar.set(k, v); }
  cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
};

async function signIn() {
  const csrf = await fetch(`${BASE}/api/auth/csrf`);
  keep(csrf);
  const { csrfToken } = await csrf.json();
  const done = await fetch(`${BASE}/api/auth/callback/test-credentials`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    body: new URLSearchParams({ csrfToken, email: "test@affinitybridge.com", password: PASSWORD, callbackUrl: BASE, json: "true" }),
  });
  keep(done);
  assert.ok(/session-token/.test(cookie), `signing in gave no session: ${done.status}`);
}

const page = async (path) => {
  const response = await fetch(`${BASE}${path}`, { headers: { cookie }, redirect: "manual" });
  assert.equal(response.status, 200, `${path}: ${response.status}`);
  return response.text();
};

before(async () => {
  execFileSync("rm", ["-rf", env.DATA_LOCAL_PATH]);
  execFileSync("npm", ["run", "data:local:init"], { env, stdio: "pipe" });
  execFileSync("npm", ["run", "data:seed"], { env, stdio: "pipe" });
  // Its own process group, so that the whole tree can be stopped: a child left holding the output pipes keeps this run open.
  server = spawn("npx", ["next", "dev", "--port", String(PORT)], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.stdout.on("data", (d) => { log += d; });
  server.stderr.on("data", (d) => { log += d; });
  await until(async () => { assert.ok((await fetch(`${BASE}/login`)).status < 500); }, 240_000, "the application did not start");
  await signIn();
}, { timeout: 300_000 });

after(() => { if (server?.pid) try { process.kill(-server.pid, "SIGKILL"); } catch {} });

const WORKSPACE = (client, id) => `/clients/${client}/workspaces/${id}`;

test("a workspace with no GitLab project says so, says what is hidden, that nothing is broken, and links to where to add it", { timeout: 300_000 }, async () => {
  const missing = await page(WORKSPACE("globex", "globex-microsite"));
  const full = await page(WORKSPACE("umbrella", "umbrella-site"));
  const words = text(missing);
  assert.match(words, MISSING, "the page says the workspace has no GitLab project");
  assert.match(words, NOT_BROKEN, "the page says nothing is broken");
  const hidden = [...headings(full)].filter((h) => !headings(missing).has(h));
  assert.ok(hidden.length > 0, "the seed's two workspaces differ in the sections they show");
  assert.ok(hidden.some((h) => words.toLowerCase().includes(h)), `the page names a section that is hidden because of it (${hidden.join(", ")})`);
  assert.match(missing, /href="[^"]*\/workspaces\/globex-microsite\/edit[^"]*"/, "the page links to where the repository is added");
});

test("a workspace with a GitLab project and no snapshot yet is not told its project is missing, and is told what is happening", { timeout: 300_000 }, async () => {
  const waiting = text(await page(WORKSPACE("globex", "globex-portal")));
  const full = text(await page(WORKSPACE("umbrella", "umbrella-site")));
  assert.doesNotMatch(waiting, MISSING);
  // What the waiting page says that the finished page does not, judged sentence by sentence.
  const extra = waiting.split(/(?<=[.!?])\s+/).filter((sentence) => !full.includes(sentence.trim()));
  assert.ok(extra.some((sentence) => WAITING.test(sentence)), `the page says it is waiting for the snapshot; new on it: ${extra.join(" | ").slice(0, 400)}`);
});

test("a workspace with its snapshot shows no notice", { timeout: 300_000 }, async () => {
  const full = text(await page(WORKSPACE("umbrella", "umbrella-site")));
  assert.doesNotMatch(full, MISSING);
  assert.doesNotMatch(full, NOT_BROKEN);
});

test("the client page marks the workspaces with no GitLab project, each at its own entry, and not the one that has one", { timeout: 300_000 }, async () => {
  const html = await page("/clients/globex");
  const at = (id) => { const i = html.indexOf(`/workspaces/${id}`); assert.ok(i >= 0, `the client page lists ${id}`); return i; };
  const ids = ["globex-microsite", "globex-portal", "globex-shop"];
  const order = ids.map((id) => [id, at(id)]).sort((x, y) => x[1] - y[1]);
  const entry = (id) => { const k = order.findIndex(([name]) => name === id); return text(html.slice(order[k][1], order[k + 1]?.[1] ?? html.length)); };
  assert.match(entry("globex-microsite"), MISSING, "globex-microsite has no GitLab project and is marked");
  assert.match(entry("globex-shop"), MISSING, "globex-shop has no GitLab project and is marked");
  assert.doesNotMatch(entry("globex-portal"), MISSING, "globex-portal has a GitLab project and is not marked");
});
