// Intent: `convey github connect` (the task's brief): the app is registered through GitHub's manifest flow with a
// loopback redirect, asking only for contents, issues and pull requests write and checks, actions and metadata read,
// with no webhook; its id and key go to the credential store and are never printed. GitHub is played.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { connect, PERMISSIONS } from "../src/github-connect.ts";

test("the manifest asks for the agreed permissions, the callback stores the id and key and prints neither", async () => {
  const PEM = "-----BEGIN RSA PRIVATE KEY-----\nplayed-key-material\n-----END RSA PRIVATE KEY-----\n";
  const converted: string[] = [];
  const github = createServer((request, response) => {
    converted.push(request.url!);
    response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: 55, slug: "conveyor-x", pem: PEM, webhook_secret: "w", client_secret: "c" }));
  });
  await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
  const api = `http://127.0.0.1:${(github.address() as { port: number }).port}`;
  const stored: [string, string][] = [];
  const shown: string[] = [];
  try {
    const finished = connect({ api, web: "https://github.example", show: (url) => void shown.push(url), store: async (name, value) => void stored.push([name, value]) });
    await until(() => shown.length > 0);
    const page = await (await fetch(shown[0]!)).text();
    const [, json] = /name=manifest value="([^"]*)"/.exec(page)!;
    const manifest = JSON.parse(json!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))));
    assert.deepEqual(manifest.default_permissions, PERMISSIONS);
    assert.deepEqual(PERMISSIONS, { contents: "write", issues: "write", pull_requests: "write", checks: "read", actions: "read", metadata: "read" });
    assert.equal(manifest.hook_attributes.active, false);
    assert.match(manifest.redirect_url, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    assert.match(page, /action="https:\/\/github\.example\/settings\/apps\/new\?state=[0-9a-f]{48}"/);
    const state = /state=([0-9a-f]+)/.exec(page)![1]!;

    // Someone else's answer is refused.
    assert.equal((await fetch(`${manifest.redirect_url}?code=abc&state=${"0".repeat(48)}`)).status, 400);
    assert.deepEqual(stored, []);
    assert.equal((await fetch(`${manifest.redirect_url}?code=abc123&state=${state}`)).status, 200);
    const app = await finished;
    assert.deepEqual(app, { slug: "conveyor-x", install: "https://github.example/apps/conveyor-x/installations/new" });
    assert.deepEqual(stored, [["github-app-id", "55"], ["github-app-key", PEM]]);
    assert.deepEqual(converted, ["/app-manifests/abc123/conversions"]);
    assert.ok(![...shown, JSON.stringify(app)].join().includes("played-key-material"));
  } finally {
    github.close();
  }
});

const until = async (what: () => boolean) => {
  for (let i = 0; i < 500 && !what(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(what(), "timed out");
};
