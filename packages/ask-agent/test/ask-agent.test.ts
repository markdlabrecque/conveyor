// Intent: FOUN-92, the ask-agent part of FOUN-88's approved plan - one POST
// address that needs a loopback Host, a same-origin Origin and a JSON body; a
// tool list fixed to the eight read tools, refusing any other; a 24-hour
// spending limit counted apart from the runs. ask-agent.journey.ts runs the
// agent itself; these need no Docker.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
import { costFile, fixedTools, refusal, settings, spentLast24h, TOOLS } from "@conveyor/ask-agent";
import { replayed } from "../../ask/test/recordings.ts";
import { ROOT, serving } from "./support.ts";

const EIGHT = ["now", "find_runs", "run_story", "step_detail", "search_log", "measures", "guide", "settings"];

/** A box nothing may open: every request here is answered before one is needed. */
const unused = () => {
  const opened: string[] = [];
  return { opened, sandbox: { box: async (id: string) => { opened.push(id); throw new Error("no box in this test"); }, sweep: async () => {} } };
};

test("the agent's tools are the eight read tools and no other", async () => {
  assert.deepEqual([...TOOLS], EIGHT);
  assert.deepEqual(fixedTools({ ...(await replayed([])), root: ROOT }).map((t) => t.name), EIGHT);
});

test("any tool beyond the eight is refused, as is a missing one, another server or another model", () => {
  const init = { model: "claude-sonnet-5-5", tools: EIGHT.map((t) => `mcp__conveyor__${t}`), mcp_servers: [{ name: "conveyor", status: "connected" }] };
  const check = (more: object) => refusal({ ...init, ...more }, "claude-sonnet-5-5");
  assert.equal(check({}), null);
  for (const tool of ["Bash", "Read", "mcp__conveyor__run_start", "mcp__other__now"]) assert.match(check({ tools: [...init.tools, tool] })!, new RegExp(`also reports ${tool}$`));
  assert.match(check({ tools: init.tools.slice(1) })!, /no tool mcp__conveyor__now/);
  assert.match(check({ mcp_servers: [...init.mcp_servers, { name: "other", status: "connected" }] })!, /tools alone/);
  assert.match(check({ model: "claude-opus-5-5" })!, /would use model "claude-opus-5-5"/);
});

test("the settings are the plan's model and limits, with no spending limit", () => {
  assert.deepEqual(settings(), { model: "claude-sonnet-5-5", turns: 12, usd: 0.5, minutes: 2, idleMinutes: 30, dailyUsd: null });
});

test("a question is taken only from Conveyor's own page on this computer, as JSON", async () => {
  const box = unused();
  const served = await serving({ sandbox: box.sandbox });
  try {
    const body = { question: "What is running?" };
    const status = async (headers: { [name: string]: string }, sent: unknown = body, path = "/api/ask", method = "POST") =>
      (await served.send(path, sent, headers, method)).status;
    for (const path of ["/api/ask", "/api/ask/stop", "/api/ask/end"]) {
      assert.equal(await status({ host: "evil.example" }, body, path), 403, "another site's name");
      assert.equal(await status({ origin: "http://evil.example" }, body, path), 403, "another site's page");
      assert.equal(await status({ origin: "http://127.0.0.1:1" }, body, path), 403, "another port of this computer");
      assert.equal(await status({ origin: "" }, body, path), 403, "no origin");
      assert.equal(await status({ "content-type": "text/plain" }, body, path), 415, "a form another page can post");
    }
    assert.equal(await status({}, "{not json"), 400);
    assert.equal(await status({}, { question: "  " }), 400);
    assert.equal(await status({}, { question: "x".repeat(4001) }), 400);
    assert.equal(await status({}, { question: "x".repeat(20_000) }), 413);
    assert.equal(await status({}, { ...body, session: "gone" }), 404);
    assert.equal(await status({}, undefined, "/api/ask", "PUT"), 405);
    assert.deepEqual(box.opened, []);
  } finally {
    await served.close();
  }
});

// Intent: a defect - the page opened through Tailscale Serve was refused, and so was its Ask panel.
test("with an extra host name, a question is also taken from that name's https page, and no other", async () => {
  const name = "machine.example.ts.net";
  const box = unused();
  const served = await serving({ sandbox: box.sandbox, allowHost: name });
  try {
    // An empty question passes the address checks and is refused after them, with 400.
    const status = async (host: string, origin: string) => (await served.send("/api/ask", { question: "" }, { host, origin })).status;
    assert.equal(await status(`${name}:4680`, `https://${name}:4680`), 400);
    assert.equal(await status(name, `https://${name}`), 400);
    assert.equal(await status(served.host, `http://${served.host}`), 400, "the loopback page still asks");
    assert.equal(await status(`${name}:4680`, `http://${name}:4680`), 403, "not over https");
    assert.equal(await status(`${name}:4680`, `https://${name}`), 403, "another port of that name");
    assert.equal(await status(`${name}:4680`, "https://evil.example"), 403, "another site's page");
    assert.equal(await status(served.host, `https://${name}:4680`), 403, "that name's page, asking the loopback name");
    assert.equal(await status(served.host, `https://${served.host}`), 403, "https on a loopback name");
    for (const other of ["other.example.ts.net", `x.${name}`, `${name}.evil.example`]) assert.equal(await status(other, `https://${other}`), 403, other);
    assert.equal((await served.send("/api/ask", undefined, { host: `${name}:4680` }, "GET")).status, 200);
  } finally {
    await served.close();
  }
});

test("the chat's own spending of the last 24 hours holds it at its limit, and is no run's", async () => {
  const box = unused();
  const served = await serving({ sandbox: box.sandbox, settings: { ...settings(), dailyUsd: 1 } });
  try {
    const at = (hoursAgo: number, costUsd: number) =>
      appendFileSync(costFile(served.dataDir), `${JSON.stringify({ at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), ms: 1000, tools: [], costUsd })}\n`);
    at(25, 5);
    at(2, 0.6);
    assert.equal(await spentLast24h(served.dataDir), 0.6);
    at(1, 0.4);
    const held = await served.send("/api/ask", { question: "What is running?" });
    assert.equal(held.status, 429);
    assert.match(held.body.error, /limit of \$1\.00 in 24 hours is reached/);
    assert.deepEqual((await served.send("/api/ask", undefined, {}, "GET")).body, { spentUsd: 1, limitUsd: 1, busy: false });
    assert.deepEqual(box.opened, []);
  } finally {
    await served.close();
  }
});
