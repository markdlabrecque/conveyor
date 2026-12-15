// Intent: the plan's "one trace per run, one span per step, with the manifest's
// pins and the step's outcome as attributes. Off unless an endpoint is configured."
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { library } from "./stand-ins.ts";
import { git, sandbox } from "./support.ts";

test("a finished run is sent as one trace with a span per step execution", async (t) => {
  const box = sandbox();
  const received: { path: string; body: any }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push({ path: request.url!, body: JSON.parse(body) });
      response.end("{}");
    });
  });
  t.after(() => void server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { engine, store, create } = library(box, { otlpEndpoint: endpoint });
  const runId = await create("greeter", { id: "GR-40" });
  await engine.drive(runId);
  await store.close();

  assert.deepEqual(received.map((r) => r.path), ["/v1/traces"]);
  const spans = received[0]!.body.resourceSpans[0].scopeSpans[0].spans as any[];
  const [root, ...steps] = spans;
  assert.deepEqual(steps.map((s) => s.name), ["setup", "baseline", "implement", "verify"]);
  assert.ok(spans.every((s) => s.traceId === root.traceId && /^[0-9a-f]{32}$/.test(s.traceId)));
  assert.ok(steps.every((s) => s.parentSpanId === root.spanId && BigInt(s.endTimeUnixNano) >= BigInt(s.startTimeUnixNano)));
  assert.equal(new Set(spans.map((s) => s.spanId)).size, spans.length);
  const value = (span: any, key: string) => Object.values(span.attributes.find((a: any) => a.key === key)?.value ?? {})[0];
  assert.equal(value(root, "foundry.definitions.commit"), git(box.factory, "rev-parse", "HEAD"));
  assert.equal(value(root, "foundry.run.state"), "delivered");
  assert.equal(value(steps[3], "foundry.gate.exit_codes"), "test=0");
  assert.equal(value(steps[3], "foundry.step.status"), "succeeded");
});

test("a collector that is down warns and leaves the run delivered", async () => {
  const box = sandbox();
  const warnings: string[] = [];
  const { engine, store, create } = library(box, { otlpEndpoint: "http://127.0.0.1:9", warn: (m) => warnings.push(m) });
  assert.equal(await engine.drive(await create("greeter", { id: "GR-41" })), "delivered");
  assert.match(warnings.join(), /was not exported/);
  await store.close();
});
