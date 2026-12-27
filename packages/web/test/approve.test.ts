// Intent: the task that added the Approve button - "Add an Approve button for a
// waiting plan on Conveyor's Now page... Conveyor must check who is asking before it
// starts work, for example by the identity Tailscale Serve passes on, accept only
// a listed approver of that project, refuse every other origin, and record who
// approved and that it came from the page. Approval on the ticket keeps working as
// it does now. A plan that lists protected files follows the project's protectedOk
// setting." The captain's words with it: "refused when identity is missing or
// forged, with tests for each refusal". The runs are real engine runs against the
// played trackers; only the model is played. This process stands for Tailscale's
// daemon where `proxyUid` is its own user, and for any other program where not.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { loadDefinitions, validate } from "@conveyor/kernel";
import { serveView, type Now, type ViewOptions } from "@conveyor/web";
import { played } from "../../trackers/test/harness.ts";
import { approvers, box, commitAll, configure, write, type Play } from "../../trackers/test/support.ts";
// @ts-expect-error The page's own script, served as it is.
import { action, pendingPlans, plansTab, ticketLink } from "../page/now.js";

const HOST = "machine.example.ts.net";
const LISTED: Play = { planFiles: ["src/slug.js", "LICENSE"], alsoWrites: [{ LICENSE: "MIT\n" }] };
/** alice is an approver and may use the page; carol is mapped to nobody who approves this project. */
const PAGE = 'pageApprovers: { "alice@github": "alice" },';

const views: Awaited<ReturnType<typeof serveView>>[] = [];
before(() => void delete process.env.NODE_TEST_CONTEXT);
after(() => views.forEach((v) => (v.server.closeAllConnections(), v.server.close())));

type Headers = { [name: string]: string | string[] };
const SERVED: Headers = { host: HOST, origin: `https://${HOST}`, "content-type": "application/json", "tailscale-user-login": "alice@github" };

async function start(kind: "github" | "gitlab", play: Play = {}, protectedOk?: "typed", view: Partial<ViewOptions> = {}) {
  const t = await played(kind, play, ["alice"], "thumbs-up", PAGE, protectedOk);
  const run = t.start();
  const served = await serveView({
    dataDir: t.made.data, allowHost: HOST, proxyUid: process.getuid!(),
    approvals: { offer: (id, who) => run.intake.pageOffer(id, who), approve: (id, plan, who) => run.intake.approveFromPage(id, plan, who) },
    ...view,
  });
  views.push(served);
  // fetch sets the Host header itself, so the requests are made by hand.
  const ask = (method: string, path: string, headers: Headers, body = "") => new Promise<{ status: number; body: any }>((done, failed) => {
    request(new URL(path, served.url), { method, headers: { ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => done({ status: response.statusCode!, body: JSON.parse(text) }));
    }).on("error", failed).end(body);
  });
  await run.tick();
  const runId = (await run.runs())[0]!.runId;
  const now = async (headers: Headers = SERVED) => (await ask("GET", "/api/now", headers)).body as Now;
  const offered = async (headers: Headers = SERVED) => (await now(headers)).tickets[0]!.approve;
  const approve = (plan: string, headers: Headers = SERVED, body = JSON.stringify({ runId, plan })) => ask("POST", "/api/approve", headers, body);
  const waiting = async () => (await run.events()).every((e) => e.type !== "gate.answered");
  return { t, run, runId, now, offered, approve, waiting };
}

const without = (name: string): Headers => Object.fromEntries(Object.entries(SERVED).filter(([key]) => key !== name));

for (const kind of ["github", "gitlab"] as const) {
  describe(`on ${kind}`, () => {
    test("a listed approver approves a waiting plan from the page, and the journal says who and from where", async () => {
      const { t, run, offered, approve } = await start(kind);
      assert.deepEqual(await offered(), { plan: t.plan(), allows: [] });
      assert.deepEqual(await approve(t.plan()), { status: 200, body: { approved: true } });
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      const command = (await run.events()).filter((e) => e.type === "ticket.command").map((e) => e.payload);
      assert.deepEqual(command, [{ comment: "page:approve:1", command: "approve", outcome: "applied", via: "page", by: "alice", identity: "alice@github" }]);
    });

    test("a plan that lists a protected file names it, and approving allows exactly it", async () => {
      const { t, run, offered, approve } = await start(kind, LISTED);
      assert.deepEqual(await offered(), { plan: t.plan(), allows: ["LICENSE"] });
      assert.equal((await approve(t.plan())).status, 200);
      await run.tick();
      assert.equal((await run.runs())[0]!.state, "delivered");
      assert.equal((await run.events()).find((e) => e.type === "gate.answered")!.payload.comment, "allow: LICENSE");
      assert.deepEqual((await run.events()).find((e) => e.type === "ticket.command")!.payload.allowed, ["LICENSE"]);
    });

    test("where the allow line must be typed, the page neither offers nor approves a plan that lists a protected file", async () => {
      const { t, offered, approve, waiting } = await start(kind, LISTED, "typed");
      assert.equal(await offered(), undefined);
      const refused = await approve(t.plan());
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /typed on the ticket/);
      assert.equal(await waiting(), true);
    });
  });
}

test("the Plans tab shows to everyone who sees the page, and goes once the plan is approved", async () => {
  const { t, run, runId, now, approve } = await start("github");
  for (const headers of [SERVED, { ...SERVED, "tailscale-user-login": "carol@github" }, without("tailscale-user-login"), { ...SERVED, host: "127.0.0.1" }]) {
    const { tickets } = await now(headers);
    assert.deepEqual(plansTab(tickets), { hidden: false, text: "Plans (1)" });
    assert.deepEqual(action(tickets[0]).slice(0, 2), ["Review plan", `#/plans/${runId}`]);
    assert.equal(ticketLink(tickets[0]), "https://github.com/markdlabrecque/foundry-pilot/issues/7");
  }
  assert.equal((await approve(t.plan())).status, 200);
  assert.deepEqual(pendingPlans((await now()).tickets), []);
  assert.equal(plansTab((await now()).tickets).hidden, true);
  await run.tick();
  assert.equal(plansTab((await now()).tickets).hidden, true);
});

describe("who is refused, and the plan goes on waiting", () => {
  let page: Awaited<ReturnType<typeof start>>;
  before(async () => void (page = await start("github")));

  const refusals: [string, Headers, RegExp][] = [
    ["no identity, as from a tagged device or Funnel", without("tailscale-user-login"), /did not say who is asking/],
    ["a login the project does not list", { ...SERVED, "tailscale-user-login": "mallory@github" }, /not an approver/],
    ["the tracker login of an approver, which is no Tailscale login", { ...SERVED, "tailscale-user-login": "alice" }, /not an approver/],
    ["two identities", { ...SERVED, "tailscale-user-login": ["mallory@github", "alice@github"] }, /did not say who is asking/],
    ["no origin", without("origin"), /Only this page/],
    ["another site's origin", { ...SERVED, origin: "https://evil.example" }, /Only this page/],
    ["another port of the same name", { ...SERVED, origin: `https://${HOST}:4455` }, /Only this page/],
    ["the name without TLS", { ...SERVED, origin: `http://${HOST}` }, /Only this page/],
    ["a loopback name, which Serve does not use", { ...SERVED, host: "127.0.0.1", origin: "http://127.0.0.1" }, /did not say who is asking/],
    ["another host name", { ...SERVED, host: "evil.example", origin: "https://evil.example" }, /unknown host/],
  ];
  for (const [name, headers, why] of refusals) {
    test(name, async () => {
      const answer = await page.approve(page.t.plan(), headers);
      assert.equal(answer.status, 403);
      assert.match(answer.body.error, why);
      assert.equal(await page.waiting(), true);
    });
  }

  test("none of them is offered the button either", async () => {
    for (const headers of [without("tailscale-user-login"), { ...SERVED, "tailscale-user-login": "mallory@github" }, { ...SERVED, host: "127.0.0.1" }]) {
      assert.equal(await page.offered(headers), undefined);
    }
  });

  test("a body that is not JSON, as a plain form would send", async () => {
    const answer = await page.approve(page.t.plan(), { ...SERVED, "content-type": "text/plain" });
    assert.equal(answer.status, 400);
    assert.equal(await page.waiting(), true);
  });

  test("a plan that is not the one waiting", async () => {
    const answer = await page.approve("0123456789");
    assert.equal(answer.status, 409);
    assert.match(answer.body.error, /no longer the one waiting/);
    assert.equal(await page.waiting(), true);
  });

  test("an approver taken off the list since the last poll", async () => {
    const file = join(page.t.made.factory, "factory/projects/pilot.ts");
    write(page.t.made.factory, { "factory/projects/pilot.ts": readFileSync(file, "utf8").replace('approvers: ["alice"]', 'approvers: ["bob"]') });
    commitAll(page.t.made.factory, "chore: change the approvers");
    // alice@github is still mapped to alice, who is no longer one of the approvers.
    const answer = await page.approve(page.t.plan());
    assert.equal(answer.status, 403);
    assert.equal(await page.waiting(), true);
  });
});

test("a header written by a program that is not Tailscale's daemon is not believed", async () => {
  // The daemon is root; this process is not, and sends exactly what Serve would.
  const { t, offered, approve, waiting } = await start("github", {}, undefined, { proxyUid: undefined });
  assert.notEqual(process.getuid!(), 0, "run as a user other than root");
  assert.equal(await offered(), undefined);
  const answer = await approve(t.plan());
  assert.equal(answer.status, 403);
  assert.match(answer.body.error, /did not say who is asking/);
  assert.equal(await waiting(), true);
});

test("a ticket closed since the last poll is not approved", async () => {
  const { t, approve, waiting } = await start("github");
  (t.issue as { state: string }).state = "closed";
  const answer = await approve(t.plan());
  assert.equal(answer.status, 409);
  assert.match(answer.body.error, /closed/);
  assert.equal(await waiting(), true);
});

test("a fault while the plan still waits is thrown, not reported as a stale plan", async () => {
  const { t, run, runId, waiting } = await start("github");
  const answerGate = run.engine.answerGate.bind(run.engine);
  run.engine.answerGate = async () => {
    run.engine.answerGate = answerGate;
    throw new Error("the journal is full");
  };
  await assert.rejects(run.intake.approveFromPage(runId, t.plan(), "alice@github"), /the journal is full/);
  assert.equal(await waiting(), true);
  assert.equal((await run.events()).some((e) => e.type === "ticket.command"), false);
});

test("a project may list for the page only its own approvers", async () => {
  const made = box();
  approvers(made, ["alice"]);
  configure(made, 'pageApprovers: { "mallory@github": "mallory" },');
  assert.deepEqual(validate((await loadDefinitions(made.factory)).definitions), ['project "pilot": pageApprovers maps each Tailscale login to one of the approvers']);
});
