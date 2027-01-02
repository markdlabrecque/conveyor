// Intent: CNV-201 - `convey serve` tells a notify address when a run waits on a person, fails, or is ready for review,
// once, never repeated after a restart, and never at the run's cost. The receiver is a local HTTP server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Engine, SqliteJournal, loadDefinitions, type Event, type NewEvent } from "@conveyor/kernel";
import { readNotifySettings, sendNotification, watchRuns, type NotifySettings, type RunFacts } from "../src/notify.ts";
import { clean, sandbox } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const CLI = fileURLToPath(new URL("../src/conveyor.ts", import.meta.url));
const TOKEN = ["notify", "test", "value", String(5125)].join("-");
const ISSUE = "https://github.com/acme/greeter/issues/1";
const CHANGE = "https://github.com/acme/greeter/pull/7";

interface Received { method: string; headers: IncomingHttpHeaders; body: { title: string; body: string; url?: string } }

/** A receiver that answers 200, 500, or never. */
async function receiver(t: TestContext, mode: "ok" | "500" | "hang" = "ok"): Promise<{ url: string; got: Received[] }> {
  const got: Received[] = [];
  const server: Server = createServer((request, response) => {
    let text = "";
    request.on("data", (d: Buffer) => void (text += d));
    request.on("end", () => {
      got.push({ method: request.method!, headers: request.headers, body: JSON.parse(text) });
      if (mode !== "hang") response.writeHead(mode === "ok" ? 200 : 500).end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/x/mark.notify/send`, got };
}

function tokenFile(dir: string): string {
  const path = join(dir, "token");
  writeFileSync(path, `${TOKEN}\n`);
  return path;
}

const FACTS: RunFacts = { project: "greeter", ticket: "GR-1", title: "Trim spaces from slugs", workflow: "fix-and-test", issueUrl: ISSUE, polled: false };
const settle = (ms = 300) => new Promise((done) => setTimeout(done, ms));
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await settle(20)) if (Date.now() > end) throw new Error("timed out");
}

function watched(path: string, settings: NotifySettings, facts: (runId: string) => RunFacts = () => FACTS) {
  const store = new SqliteJournal(path);
  const logged: string[] = [];
  const warn = (line: string) => void logged.push(line);
  watchRuns(store, { facts: async (runId) => facts(runId), send: (message) => sendNotification(settings, message, warn), warn });
  return { store, logged };
}

test("one request per gate that waits for a person and per run end a person wants to hear of", { timeout: 30_000 }, async (t) => {
  const base = scratch("notify");
  const { url, got } = await receiver(t);
  const settings = { url, tokenFile: tokenFile(base) };
  const polled = new Set(["r-polled", "r-fast"]);
  const path = join(base, "journal.sqlite");
  const facts = (runId: string): RunFacts => ({ ...FACTS, polled: polled.has(runId), workflow: runId === "r-catch" ? "revise-catch-up" : "fix-and-test" });
  const { store, logged } = watched(path, settings, facts);
  const gate = (visit: number): NewEvent => ({ type: "gate.opened", step: "approve-plan", payload: { visit, question: "Go?", choices: ["approve", "reject"], expiresAt: Date.now() + 60_000 } });
  const expect = async (count: number) => {
    await settle();
    await until(() => got.length >= count);
    await settle();
    assert.equal(got.length, count, JSON.stringify(got.map((g) => g.body)));
  };

  await store.append("r-gate", gate(1));
  await expect(0);
  await store.append("r-gate", { type: "run.waiting" });
  await expect(1);
  assert.equal(got[0]!.method, "POST");
  assert.equal(got[0]!.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(got[0]!.headers["content-type"], "application/json");
  assert.deepEqual(got[0]!.body, { title: "Conveyor: needs you", body: "greeter GR-1: Trim spaces from slugs", url: ISSUE });

  // A gate Conveyor answers itself says nothing.
  await store.append("r-auto", gate(1));
  await store.append("r-auto", { type: "gate.answered", step: "approve-plan", payload: { visit: 1, choice: "approve", comment: "", via: "auto" } });
  await expect(1);

  // A tracked ticket is told once its question is on the ticket, not when the gate opens.
  await store.append("r-polled", gate(1));
  await store.append("r-polled", { type: "run.waiting" });
  await expect(1);
  await store.append("r-polled", { type: "ticket.asked", step: "approve-plan", payload: { visit: 1 } });
  await expect(2);
  assert.equal(got[1]!.body.title, "Conveyor: needs you");

  // The label that skips approval answers it at the intake's poll.
  await store.append("r-fast", gate(1));
  await store.append("r-fast", { type: "ticket.fast", step: "approve-plan", payload: { visit: 1, outcome: "given", label: "no-plan-review" } });
  await store.append("r-fast", { type: "ticket.asked", step: "approve-plan", payload: { visit: 1 } });
  await expect(2);

  await store.append("r-np", { type: "run.finished", payload: { state: "needs_person", reason: "x", routed: true } });
  await expect(3);
  assert.deepEqual(got[2]!.body, { title: "Conveyor: needs you", body: "greeter GR-1: Trim spaces from slugs", url: ISSUE });
  await store.append("r-failed", { type: "run.finished", payload: { state: "failed", reason: "secret error text", routed: true } });
  await expect(4);
  assert.deepEqual(got[3]!.body, { title: "Conveyor: run failed", body: "greeter GR-1: Trim spaces from slugs", url: ISSUE });
  await store.append("r-done", { type: "step.finished", step: "deliver", payload: { visit: 1, kind: "deliver", status: "succeeded", output: { url: CHANGE } } });
  await store.append("r-done", { type: "run.finished", payload: { state: "delivered", reason: "delivered", routed: true } });
  await expect(5);
  assert.deepEqual(got[4]!.body, { title: "Conveyor: ready for review", body: "greeter GR-1: Trim spaces from slugs", url: CHANGE });
  assert.ok(got.every((g) => g.headers.authorization === `Bearer ${TOKEN}`));

  await store.append("r-cancel", { type: "run.finished", payload: { state: "cancelled", reason: "the plan was refused", routed: true } });
  await store.append("r-catch", { type: "run.finished", payload: { state: "delivered", reason: "delivered", routed: true } });
  await store.append("r-wait", gate(1));
  await expect(5);
  assert.deepEqual(logged, []);
  await store.close();

  // A restart over the same journal: the still-open gate is driven again and says nothing.
  const again = watched(path, settings, facts);
  t.after(() => again.store.close());
  await again.store.append("r-wait", { type: "run.waiting" });
  await again.store.append("r-gate", { type: "run.waiting" });
  await expect(5);
});

test("a long title and body are cut, and an ftp or overlong url is left out", async (t) => {
  const { url, got } = await receiver(t);
  const settings = { url, tokenFile: tokenFile(scratch("notify-cut")) };
  const warn = (line: string) => assert.fail(line);
  await sendNotification(settings, { title: "t".repeat(300), body: "b".repeat(3000), url: "ftp://example.test/x" }, warn);
  await sendNotification(settings, { title: "t", body: "b", url: `https://example.test/${"a".repeat(1000)}` }, warn);
  await sendNotification(settings, { title: "t", body: "b", url: "https://example.test/ok" }, warn);
  assert.deepEqual(got.map((g) => g.body), [
    { title: "t".repeat(200), body: "b".repeat(2000) }, { title: "t", body: "b" }, { title: "t", body: "b", url: "https://example.test/ok" },
  ]);
});

for (const mode of ["refuses", "500", "hang"] as const) {
  test(`a run ends as usual when the notify address ${mode === "refuses" ? "refuses" : mode === "500" ? "errors" : "never answers"}`, { timeout: 30_000 }, async (t) => {
    const base = scratch(`notify-${mode}`);
    let url: string;
    if (mode === "refuses") {
      const closed = createServer();
      await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
      url = `http://127.0.0.1:${(closed.address() as { port: number }).port}/`;
      await new Promise((done) => closed.close(done));
    } else url = (await receiver(t, mode)).url;
    const { store, logged } = watched(join(base, "journal.sqlite"), { url, tokenFile: tokenFile(base) });
    t.after(() => store.close());
    const began = Date.now();
    const event: Event = await store.append("r-1", { type: "run.finished", payload: { state: "failed", reason: "x", routed: true } });
    assert.ok(Date.now() - began < 1_000, "the append did not wait for the notification");
    assert.equal(event.type, "run.finished");
    assert.equal((await store.events("r-1")).length, 1);
    await until(() => logged.length > 0, 15_000);
    await settle();
    assert.equal(logged.filter((l) => l.startsWith("notify:")).length, 1, logged.join("\n"));
    assert.match(logged[0]!, mode === "refuses" ? /could not be reached/ : mode === "500" ? /answered 500/ : /did not answer within 10s/);
    assert.ok(logged.every((l) => !l.includes(TOKEN)));
  });
}

test("settings: none without credentials or a file, one line for an unusable file, ~/ is home", () => {
  const base = scratch("notify-settings");
  const credentials = join(base, "credentials");
  const lines: string[] = [];
  const warn = (line: string) => void lines.push(line);
  assert.equal(readNotifySettings(undefined, warn), null);
  assert.equal(readNotifySettings(credentials, warn), null);
  assert.deepEqual(lines, []);
  for (const text of ["{", '{"url":"ftp://x","tokenFile":"t"}', '{"url":"http://x/"}']) {
    writeFileSync(join(base, "notify.json"), text);
    assert.equal(readNotifySettings(credentials, warn), null);
  }
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => /^notify: .*notify\.json is not usable: .*; notifications are off$/.test(l)), lines.join("\n"));
  writeFileSync(join(base, "notify.json"), '{"url":"http://127.0.0.1:8799/x/mark.notify/send","tokenFile":"~/.config/pi-notify/token"}');
  const settings = readNotifySettings(credentials, warn)!;
  assert.equal(settings.url, "http://127.0.0.1:8799/x/mark.notify/send");
  assert.equal(settings.tokenFile, join(process.env.HOME ?? "", ".config/pi-notify/token"));
});

/** Starts `serve` with credentials under <base>/cfg, and resolves with its output once it lists its runs page. */
async function serve(t: TestContext, box: ReturnType<typeof sandbox>, notify?: string) {
  const cfg = join(box.base, "cfg");
  mkdirSync(cfg, { recursive: true });
  if (notify !== undefined) writeFileSync(join(cfg, "notify.json"), notify);
  const child = spawn(process.execPath, [CLI, "serve", "--port", "0", "--stop-seconds", "2", "--credentials", join(cfg, "credentials"), "--factory", box.factory, "--data", box.data],
    { env: { ...clean(), XDG_RUNTIME_DIR: join(box.base, "run") } });
  t.after(() => void child.kill("SIGKILL"));
  const output = { out: "", err: "" };
  child.stdout.on("data", (d: Buffer) => void (output.out += d));
  child.stderr.on("data", (d: Buffer) => void (output.err += d));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", () => /runs: /.test(output.out) && resolve());
    child.on("exit", () => reject(new Error(output.out + output.err)));
  });
  return output;
}

async function unstartedRun(box: ReturnType<typeof sandbox>): Promise<string> {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  try {
    const engine = new Engine({ store, dataDir: box.data });
    const ticket = { id: "GR-1", title: "Trim spaces from slugs", body: "A title with two spaces makes a double dash." };
    return await engine.createRun({ loaded: await loadDefinitions(box.factory), root: box.factory, project: "greeter", ticket: ticket as never });
  } finally {
    await store.close();
  }
}

async function stateOf(box: ReturnType<typeof sandbox>, runId: string): Promise<string | undefined> {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"), Date.now, { readOnly: true });
  try {
    return (await store.run(runId))?.state;
  } finally {
    await store.close();
  }
}

test("serve starts without notify.json, and with an invalid one", { timeout: 60_000 }, async (t) => {
  const none = await serve(t, sandbox());
  await settle();
  assert.doesNotMatch(none.out + none.err, /notify/);
  const bad = await serve(t, sandbox(), "{");
  await until(() => /not usable/.test(bad.err));
  await settle();
  assert.equal(bad.err.split("\n").filter((l) => /notify: .*notify\.json is not usable/.test(l)).length, 1, bad.err);
  assert.doesNotMatch(bad.out, /notify: on/);
});

test("serve tells of a run it drives to delivered", { timeout: 90_000 }, async (t) => {
  const box = sandbox();
  const { url, got } = await receiver(t);
  const runId = await unstartedRun(box);
  const output = await serve(t, box, JSON.stringify({ url, tokenFile: tokenFile(box.base) }));
  await until(() => /notify: on/.test(output.out));
  await until(() => got.length > 0, 60_000);
  await settle(500);
  assert.equal(await stateOf(box, runId), "delivered");
  assert.equal(got.length, 1);
  assert.equal(got[0]!.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(got[0]!.body, { title: "Conveyor: ready for review", body: "greeter GR-1: Trim spaces from slugs" });
});

test("serve delivers as usual when the notify address never answers, and logs no token", { timeout: 90_000 }, async (t) => {
  const box = sandbox();
  const { url, got } = await receiver(t, "hang");
  const runId = await unstartedRun(box);
  const output = await serve(t, box, JSON.stringify({ url, tokenFile: tokenFile(box.base) }));
  await until(() => got.length > 0, 60_000);
  assert.equal(await stateOf(box, runId), "delivered");
  await until(() => /did not answer within 10s/.test(output.err), 20_000);
  assert.equal(output.err.split("\n").filter((l) => l.includes("notify:")).length, 1, output.err);
  assert.ok(!(output.out + output.err).includes(TOKEN));
});
