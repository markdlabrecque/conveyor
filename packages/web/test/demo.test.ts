// Intent: CNV-36 - "a demo mode that can be turned on, so Foundry looks busy without real
// work: shows a number of tickets in progress, at random stages; projects: the real ones
// registered with Foundry; ticket names: made up, but should read like real tickets."
// Demo mode is off unless set; sample and pilot are not taken for real projects; nothing
// real is written, approved or started.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEMO_TITLES, demoNow, serveView, STATIONS, STEP_STATIONS, type Now, type ViewOptions } from "@conveyor/web";
import { sandbox } from "../../kernel/test/support.ts";
// @ts-expect-error The page's own script, served as it is.
import { action } from "../page/now.js";

/** A seeded random, so each run of the tests sees the same tickets. */
const seeded = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const FITS: { [station: number]: string[] } = { 0: ["line", "held", "blocked"], 1: ["planning"], 2: ["plan", "question"], 3: ["building", "stop"], 4: ["checking"], 5: ["reviewing"], 6: ["pr", "checks"] };
const made = demoNow(["pilot", "sample", "orchard", "harbour"], seeded(7), 1_000_000_000);

test("the made-up tickets sit only under real projects, never sample or pilot", () => {
  assert.equal(made.tickets.length, 13);
  assert.equal(made.demo, true);
  for (const t of made.tickets) assert.ok(["orchard", "harbour"].includes(t.project), t.project);
});

test("they are spread over stations, each in a state and step that fits its station", () => {
  assert.ok(new Set(made.tickets.map((t) => t.station)).size >= 3);
  for (const t of made.tickets) {
    assert.ok(t.station >= 0 && t.station < STATIONS.length);
    assert.ok(FITS[t.station]!.includes(t.state), `${t.state} at ${STATIONS[t.station]}`);
    if (t.step !== null) assert.equal(STEP_STATIONS[t.step], t.station);
    if (t.state === "held") assert.equal(t.heldBy, "cap");
  }
  assert.deepEqual(made.tickets.map((t) => t.since), made.tickets.map((t) => t.since).toSorted((a, b) => a - b));
});

test("the made-up chains: after names tickets on the page in their states, and holds counts who waits", () => {
  const key = (t: { project: string; ticket: string }) => `${t.project}/${t.ticket}`;
  const byKey = new Map(made.tickets.map((t) => [key(t), t]));
  const seen: { [state: string]: string } = { stop: "stopped", building: "building", blocked: "waiting", line: "waiting", held: "waiting" };
  for (const t of made.tickets) {
    for (const b of t.after) {
      const blocker = byKey.get(key(b));
      assert.ok(blocker, `${key(b)} is on the page`);
      assert.equal(b.state, seen[blocker.state]);
    }
    // Everyone who reaches this ticket by following after, counted once.
    const waiting = new Set<string>();
    const queue = [key(t)];
    for (let next = queue.shift(); next; next = queue.shift()) {
      for (const w of made.tickets) if (w.after.some((b) => key(b) === next) && !waiting.has(key(w))) waiting.add(key(w)), queue.push(key(w));
    }
    assert.equal(t.holds, waiting.size, key(t));
  }
  const head = made.tickets.find((t) => t.holds === 2)!;
  assert.ok(head);
  const middle = made.tickets.find((t) => t.after.some((b) => key(b) === key(head)))!;
  const tail = made.tickets.find((t) => t.after.some((b) => key(b) === key(middle)))!;
  assert.deepEqual(new Set([head, middle, tail].map((t) => t.project)), new Set(["orchard", "harbour"]));
  assert.ok(made.tickets.some((t) => t.state === "blocked" && t.after.length === 1 && t.after[0]!.state === "stopped"));
});

test("titles are distinct and read like real tickets, and nothing links anywhere real", () => {
  const titles = made.tickets.map((t) => t.title);
  assert.equal(new Set(titles).size, titles.length);
  for (const t of made.tickets) {
    assert.ok((DEMO_TITLES as readonly string[]).includes(t.title));
    assert.doesNotMatch(t.title, /test|demo|ticket \d/i);
    assert.equal(t.demo, true);
    assert.equal(t.issueUrl, null);
    assert.equal(t.change, null);
  }
});

test("a made-up plan has steps and files to review", () => {
  const plans = [1, 2, 3, 4, 5, 6].flatMap((seed) => demoNow(["orchard"], seeded(seed)).tickets).filter((t) => t.state === "plan");
  assert.ok(plans.length > 0);
  for (const t of plans) {
    assert.ok(t.plan!.steps.length > 0);
    assert.ok(t.plan!.files.length > 0);
  }
});

// Intent: CNV-158 - demo mode shows an example of what a stopped card says.
test("the made-up stopped ticket says what happened and a possible fix, and no other made-up ticket does", () => {
  for (const seed of [1, 2, 3, 7]) {
    const tickets = demoNow(["orchard", "harbour"], seeded(seed)).tickets;
    const stopped = tickets.filter((t) => t.state === "stop");
    assert.equal(stopped.length, 1);
    const { what, fix } = stopped[0]!.diagnosis!;
    assert.ok(what.length > 0 && what.length <= 2 && fix.length > 0 && fix.length <= 2);
    for (const line of [...what, ...fix]) assert.ok(line.length > 0 && line.length <= 160, line);
    assert.deepEqual(tickets.filter((t) => t.diagnosis !== undefined).map((t) => t.state), ["stop"]);
  }
});

test("with only sample and pilot there are no tickets", () => {
  const none = demoNow(["sample", "pilot"], seeded(1));
  assert.deepEqual(none.tickets, []);
  assert.equal(none.demo, true);
});

const box = sandbox();
const servers: Awaited<ReturnType<typeof serveView>>[] = [];
after(() => servers.forEach((s) => s.server.close()));
const serve = async (more: Partial<ViewOptions> = {}) => {
  const served = await serveView({ dataDir: box.data, factory: box.factory, ...more });
  servers.push(served);
  return (method: string, path: string, body = "") => new Promise<{ status: number; body: string }>((done, failed) => {
    request(new URL(path, served.url), { method, headers: { "content-type": "application/json" } }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (c) => (text += c)).on("end", () => done({ status: response.statusCode!, body: text }));
    }).on("error", failed).end(body);
  });
};

test("without demo, /api/now is the journal's: no demo field and no tickets", async () => {
  const ask = await serve();
  const now: Now = JSON.parse((await ask("GET", "/api/now")).body);
  assert.equal(now.demo, undefined);
  assert.deepEqual(now.tickets, []);
});

test("with demo, /api/now shows the same made-up tickets under the factory's projects, and makes no journal", async () => {
  const ask = await serve({ demo: true });
  const first = await ask("GET", "/api/now");
  assert.equal(first.status, 200);
  const now: Now = JSON.parse(first.body);
  assert.equal(now.demo, true);
  assert.ok(now.tickets.length > 0);
  for (const t of now.tickets) assert.ok(["greeter", "handbook"].includes(t.project), t.project);
  assert.equal((await ask("GET", "/api/now")).body, first.body);
  assert.equal(existsSync(join(box.data, "journal.sqlite")), false);
});

test("with demo, approving a plan is refused before anything real is asked", async () => {
  let called = false;
  const ask = await serve({
    demo: true,
    approvals: { offer: async () => null, approve: async () => { called = true; throw new Error("must not be called"); } },
  });
  const answer = await ask("POST", "/api/approve", JSON.stringify({ runId: "demo-0", plan: "demo-0" }));
  assert.equal(answer.status, 409);
  assert.match(JSON.parse(answer.body).error, /demo/);
  assert.equal(called, false);
});

test("on the page a made-up plan offers only Review plan, and a made-up pull request no link", () => {
  const base = { project: "greeter", ticket: "GRE-123", title: "Fix duplicate rows in the CSV export", runId: "demo-0", forge: null, issueUrl: null, change: null, demo: true };
  assert.deepEqual(action({ ...base, state: "plan", station: 2 }), ["Review plan", "#/plans/demo-0", false]);
  assert.equal(action({ ...base, state: "pr", station: 6 }), null);
});

test("ticket keys are unique across many seeds, even with one project", () => {
  for (let seed = 1; seed <= 500; seed++) {
    let x = seed;
    const random = () => ((x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296);
    const keys = demoNow(["orchard"], random).tickets.map((t) => `${t.project}-${t.ticket}`);
    assert.equal(new Set(keys).size, keys.length);
  }
});
