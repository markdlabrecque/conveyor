// Intent: the plan's "one trace per run, one span per step, with the manifest's
// pins and the step's outcome as attributes. Off unless an endpoint is configured."
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { loadDefinitions, type Ticket } from "@conveyor/kernel";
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
  assert.equal(value(root, "conveyor.definitions.commit"), git(box.factory, "rev-parse", "HEAD"));
  assert.equal(value(root, "conveyor.run.state"), "delivered");
  assert.equal(value(steps[3], "conveyor.gate.exit_codes"), "test=0");
  assert.equal(value(steps[3], "conveyor.step.status"), "succeeded");
});

test("a collector that is down warns and leaves the run delivered", async () => {
  const box = sandbox();
  const warnings: string[] = [];
  const { engine, store, create } = library(box, { otlpEndpoint: "http://127.0.0.1:9", warn: (m) => warnings.push(m) });
  assert.equal(await engine.drive(await create("greeter", { id: "GR-41" })), "delivered");
  assert.match(warnings.join(), /was not exported/);
  await store.close();
});

// Intent: the plan's "MCP calls carry the trace context in _meta", so that a
// caller's trace leads to the run it started and steered.
test("the root span links to the traces of the callers who started and steered the run", async (t) => {
  const box = sandbox();
  const bodies: any[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(body));
      response.end("{}");
    });
  });
  t.after(() => void server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { engine, store } = library(box, { otlpEndpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const starter = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const answerer = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
  const runId = await engine.createRun({
    loaded: await loadDefinitions(box.factory), root: box.factory, project: "handbook",
    ticket: { id: "HB-40", title: "Add the travel page" } as Ticket, traceparent: starter,
  });
  assert.equal(await engine.drive(runId), "waiting");
  await engine.answerGate(runId, "protect", "approve", "", answerer);
  assert.equal(await engine.drive(runId), "delivered");
  await store.close();

  const [root] = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  assert.deepEqual(root.links, [
    { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" },
    { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331" },
  ]);
});
