// Intent: the kernel's done-when "a real OpenTelemetry collector receives a run's
// trace". It needs Docker, so it is a journey: run it with npm run test:collector
// when the export or its attributes change.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { traceId } from "@conveyor/kernel";
import { runsIn, sandbox } from "./support.ts";

const IMAGE = "otel/opentelemetry-collector@sha256:5aa3a4501ec3748a48ec7bc1558ce8803d8250f3f859cd8fbc789f3f771dac83";
const CONFIG = `receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
`;

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const logs = (name: string) => {
  const result = spawnSync("docker", ["logs", name], { encoding: "utf8" });
  return result.stdout + result.stderr;
};

/** Resolves when the collector has logged a matching line. */
function logged(name: string, pattern: RegExp): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 30_000;
    const look = () => {
      if (pattern.test(logs(name))) return resolve();
      if (Date.now() > deadline) return reject(new Error(`the collector never logged ${pattern}:\n${logs(name)}`));
      setTimeout(look, 100);
    };
    look();
  });
}

test("a real collector receives one trace with a span per step", { timeout: 120_000 }, async (t) => {
  const box = sandbox();
  const config = join(box.base, "collector.yaml");
  writeFileSync(config, CONFIG, { mode: 0o644 });
  const name = `conveyor-collector-${process.pid}`;
  docker("run", "--detach", "--name", name, "--publish", "127.0.0.1::4318", "--volume", `${config}:/etc/otelcol/config.yaml:ro`, IMAGE);
  t.after(() => void docker("rm", "--force", name));
  await logged(name, /Everything is ready/);
  const port = docker("port", name, "4318/tcp").split(":").at(-1);

  const result = box.cli(["run", "--project", "greeter", "--ticket", box.ticket("GR-50"), "--otlp-endpoint", `http://127.0.0.1:${port}`]);
  const [run] = runsIn(result.out);
  assert.equal(run?.state, "delivered", result.err + result.out);
  assert.equal(result.err.includes("was not exported"), false, result.err);
  await logged(name, /Name +: verify/);

  const received = logs(name);
  const spans = [...received.matchAll(/Trace ID +: (\w+)[\s\S]*?Name +: (.+)/g)].map((m) => [m[1], m[2]!.trim()]);
  assert.deepEqual(spans, ["run fix-and-test", "setup", "baseline", "implement", "verify"].map((span) => [traceId(run!.id), span]));
  assert.match(received, /conveyor\.definitions\.commit: Str\([0-9a-f]{40}\)/);
  assert.match(received, /conveyor\.run\.state: Str\(delivered\)/);
  if (process.env.CONVEYOR_COLLECTOR_LOG) writeFileSync(process.env.CONVEYOR_COLLECTOR_LOG, received);
});
