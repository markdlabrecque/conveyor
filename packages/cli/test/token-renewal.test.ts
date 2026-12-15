// Intent: FOUN-39 piece 5 - the GitLab token is renewed by itself from 10 days before it expires, the new token is
// stored and read back before it is used, an unwritable store stops before rotating, and no token appears in a message.
// GitLab is played here by a small server; the credential store is the real systemd-creds, in a scratch folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenLine } from "@foundry/kernel";
import { credentialStore } from "../src/service.ts";
import { renewToken, TokenWatch } from "../src/token-renewal.ts";

const available = spawnSync("systemd-creds", ["--version"]).status === 0;
const OLD = "glpat-OLD-8f3a91c27d5e40b1";
const day = (n: number) => new Date(Date.parse("2026-12-15T12:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse("2026-12-15T12:00:00Z");

/** GitLab, played: one token at a time works; rotating ends it at once and answers with the next. */
async function gitlab(expires: string) {
  let live = OLD;
  let expiresAt = expires;
  const seen: string[] = [];
  let n = 0;
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    const send = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.headers["private-token"] !== live) return send(401, { message: "401 Unauthorized" });
    if (request.url === "/api/v4/personal_access_tokens/self") return send(200, { expires_at: expiresAt, active: true });
    if (request.url === "/api/v4/personal_access_tokens/self/rotate" && request.method === "POST") {
      live = `glpat-NEW-${++n}-5b2e77d9c013aa46`;
      expiresAt = day(360);
      return send(200, { token: live, expires_at: expiresAt });
    }
    return send(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen, live: () => live, close: () => (server.closeAllConnections(), server.close()) };
}

const scratch = () => mkdtempSync(join(tmpdir(), "foundry-renew-"));
const parts = (g: Awaited<ReturnType<typeof gitlab>>, store: ReturnType<typeof credentialStore>, held: { token: string }) => ({
  server: g.url, current: () => held.token, adopt: (t: string) => void (held.token = t), store, now: () => NOW, pause: async () => {},
});

test("from 10 days before expiry the token is rotated, stored, read back and used; before that it is left", { skip: !available && "no systemd-creds" }, async () => {
  const dir = scratch();
  const g = await gitlab(day(11));
  try {
    const store = credentialStore("gitlab-token", dir);
    await store.write(OLD);
    const held = { token: OLD };
    const watch = new TokenWatch(parts(g, store, held));
    assert.deepEqual(await watch.check(), { checkedAt: NOW, expiresAt: day(11) });
    assert.ok(!g.seen.some((s) => s.includes("rotate")), "11 days left: not rotated");

    const sooner = await gitlab(day(10));
    const watch2 = new TokenWatch(parts(sooner, store, held));
    const health = await watch2.check();
    assert.equal(health.renewal, "renewed");
    assert.equal(health.expiresAt, day(360));
    assert.equal(held.token, sooner.live(), "the running process uses the new token");
    assert.equal(await store.read(), sooner.live(), "the stored credential is the new token");
    sooner.close();
  } finally {
    g.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restart or a kill after the rotation finds the new token in the store", { skip: !available && "no systemd-creds" }, async () => {
  const dir = scratch();
  const g = await gitlab(day(5));
  try {
    const store = credentialStore("gitlab-token", dir);
    await store.write(OLD);
    const held = { token: OLD };
    // The process is killed after the new token is stored and before it is used.
    await renewToken({ ...parts(g, store, held), adopt: () => { throw new Error("killed"); } }).catch(() => {});
    const afterRestart = await credentialStore("gitlab-token", dir).read();
    assert.equal(afterRestart, g.live());
    assert.notEqual(afterRestart, OLD);
  } finally {
    g.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a credential folder that cannot be written stops before rotating", { skip: !available && "no systemd-creds" }, async () => {
  const dir = scratch();
  const g = await gitlab(day(5));
  try {
    // A file where the folder should be.
    const blocked = join(dir, "credentials");
    writeFileSync(blocked, "not a folder");
    const held = { token: OLD };
    await assert.rejects(renewToken(parts(g, credentialStore("gitlab-token", blocked), held)), /nothing was rotated/);
    assert.ok(!g.seen.some((s) => s.includes("rotate")));
    assert.equal(g.live(), OLD);
    assert.equal(held.token, OLD);
  } finally {
    g.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a store that fails after the rotation keeps the new token in memory and writes it when it can", { skip: !available && "no systemd-creds" }, async () => {
  const dir = scratch();
  const g = await gitlab(day(5));
  try {
    const real = credentialStore("gitlab-token", dir);
    await real.write(OLD);
    let broken = false;
    const store = { ...real, write: async (v: string) => { if (broken) throw new Error("disk full"); return real.write(v); }, check: async () => { await real.check(); broken = true; } };
    const held = { token: OLD };
    const watch = new TokenWatch(parts(g, store, held));
    const first = await watch.check();
    assert.equal(held.token, g.live(), "used at once, since the old token is dead");
    assert.match(first.error ?? "", /cannot store it: disk full/);
    assert.equal(await real.read(), OLD, "the store still holds the dead token");
    broken = false;
    const second = await watch.check();
    assert.equal(second.error, undefined);
    assert.equal(await real.read(), g.live());
    assert.equal(g.seen.filter((s) => s.includes("rotate")).length, 1, "rotated once");
  } finally {
    g.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed rotation or expiry read names the cause, never a token, and rotates nothing more", { skip: !available && "no systemd-creds" }, async () => {
  const dir = scratch();
  const g = await gitlab(day(5));
  try {
    const store = credentialStore("gitlab-token", dir);
    await store.write(OLD);
    const held = { token: "glpat-rejected-0000" };
    const health = await new TokenWatch(parts(g, store, held)).check();
    assert.match(health.error ?? "", /expiry not read: GitLab GET \/personal_access_tokens\/self: 401/);
    assert.ok(!JSON.stringify(health).includes("glpat-"));
    assert.ok(!g.seen.some((s) => s.includes("rotate")));
  } finally {
    g.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the status line warns from 14 days before expiry and says when it expired", () => {
  assert.equal(tokenLine({ expiresAt: "2027-01-14", checkedAt: 0 }, Date.parse("2026-12-15T12:00:00Z")), "GitLab token expires 2027-01-14, in 30 days");
  assert.equal(tokenLine({ expiresAt: "2027-01-14", checkedAt: 0 }, Date.parse("2026-12-31T12:00:00Z")), "WARNING: GitLab token expires 2027-01-14, in 14 days");
  assert.equal(tokenLine({ expiresAt: "2027-01-14", checkedAt: 0 }, Date.parse("2026-12-30T12:00:00Z")), "GitLab token expires 2027-01-14, in 15 days");
  assert.match(tokenLine({ expiresAt: "2027-01-14", checkedAt: 0 }, Date.parse("2027-01-16T12:00:00Z")), /^WARNING: GitLab token expired 2027-01-14/);
});

test("foundry service credential gitlab-token --renew rotates the stored token and prints no token", { skip: !available && "no systemd-creds" }, async () => {
  const { execFile } = await import("node:child_process");
  const dir = scratch();
  const g = await gitlab(day(200));
  try {
    const store = credentialStore("gitlab-token", join(dir, "credentials"));
    await store.write(OLD);
    const cli = new URL("../src/foundry.ts", import.meta.url).pathname;
    const out = await new Promise<{ code: number; text: string }>((resolve) => {
      execFile(process.execPath, [cli, "service", "credential", "gitlab-token", "--renew", "--name", `foundry-test-${process.pid}`, "--credentials", join(dir, "credentials"), "--data", join(dir, "data")],
        { env: { ...process.env, FOUNDRY_GITLAB_URL: g.url } }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, text: stdout + stderr }));
    });
    assert.equal(out.code, 0, out.text);
    assert.match(out.text, /gitlab-token: renewed, expires /);
    assert.ok(!out.text.includes("glpat-"), "no token is printed");
    assert.equal(await store.read(), g.live());
    assert.notEqual(g.live(), OLD);
  } finally {
    g.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
