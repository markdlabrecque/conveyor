// Intent: CNV-134 in real containers, with the real network. One step of a shared workflow reaches a public host that
// no list names; the steps before and after it reach nothing, nothing it started outlives it, it still cannot reach
// inwards or the proxy's control port, and a failure closes the opening too. Runs with `npm run test:sandbox`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DockerExecutor } from "@conveyor/sandbox";
import { DOCKER, outputs, runSpec, sandbox, useEnvironment } from "./support.ts";
import { runsIn } from "../../kernel/test/support.ts";

const get = (name: string, url: string) =>
  `node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(20000) }).then((r) => console.log("${name}", r.status), () => console.log("${name} failed"))' ${url}`;
/** Through the proxy without a tunnel, as a client that hands it the whole address. */
const plain = (name: string, url: string) =>
  `node -e 'require("http").request({ host: "conveyor-proxy", port: 3128, path: process.argv[1], headers: { host: new URL(process.argv[1]).host } }, (r) => { r.resume(); console.log("${name}", r.statusCode); }).on("error", () => console.log("${name} failed")).end()' ${url}`;
const control = `node -e 'require("net").connect({ host: "conveyor-proxy", port: 9000, timeout: 3000 }, () => console.log("control connected")).on("error", () => console.log("control failed")).on("timeout", () => { console.log("control failed"); process.exit(); })'`;
const sleeping = `for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < "$f"; echo; done | grep -c '^sleep 600' || true`;

const OPENING = `import { command, workflow } from "@conveyor/kernel";
const step = (run, more = {}) => command(run, { timeout: "2m", ...more });
export default workflow("opening", {
  title: "Opening",
  steps: {
    before: step(${JSON.stringify(get("before", "https://example.com/"))}),
    open: step(${JSON.stringify([get("open", "https://example.com/"), plain("inward", "http://localhost/"), plain("control-plain", "http://conveyor-proxy:9000/"), control, "(sleep 600 >/dev/null 2>&1 &)"].join(" && "))}, { network: "open" }),
    after: step(${JSON.stringify([get("after", "https://example.com/"), sleeping].join(" && "))}),
  },
  flow: ["before", "open", "after"],
});
`;

test("only the open step reaches a public host, and nothing it started outlives it", async () => {
  const box = sandbox();
  const greeter = join(box.factory, "factory/projects/greeter.ts");
  useEnvironment(box, { image: "node:24-slim" }, {
    "factory/workflows/opening.ts": OPENING,
    "factory/projects/greeter.ts": readFileSync(greeter, "utf8").replace('workflow: "fix-and-test"', 'workflow: "opening"'),
  });
  const result = box.cli(["run", "--project", "greeter", "--ticket", box.ticket("SB-1")], DOCKER);
  const [run] = runsIn(result.out);
  assert.ok(run, result.err + result.out);
  assert.equal(run.state, "delivered", result.err);
  const out = await outputs(box, run.id) as { [step: string]: { exitCode: number; output: string; hosts?: string[] } };
  assert.equal(out.before!.output, "before failed");
  assert.deepEqual(out.open!.output.split("\n"), ["open 200", "inward 403", "control-plain 403", "control failed"]);
  assert.ok(out.open!.hosts?.includes("example.com"), JSON.stringify(out.open));
  assert.deepEqual(out.after!.output.split("\n"), ["after failed", "0"]);
  assert.equal(out.after!.hosts, undefined);

  const log = readFileSync(join(box.data, "runs", run.id, "egress.log"), "utf8");
  assert.match(log, /"host":"example\.com".*"allowed":true,"open":true/);
});

test("work that fails while the network is open closes it and ends what it started", async (t) => {
  const box = sandbox();
  useEnvironment(box, { image: "node:24-slim" });
  const workspace = await new DockerExecutor().prepare(runSpec(box, `open-${process.pid}`));
  t.after(() => workspace.dispose());
  const signal = AbortSignal.timeout(120_000);
  await assert.rejects(workspace.openNetwork!(async () => {
    const { output } = await workspace.run(`${get("open", "https://example.com/")} && (sleep 600 >/dev/null 2>&1 &)`, signal);
    assert.equal(output.trim(), "open 200");
    throw new Error("the step failed");
  }), /the step failed/);
  assert.equal((await workspace.run(get("after", "https://example.com/"), signal)).output.trim(), "after failed");
  assert.equal((await workspace.run(sleeping, signal)).output.trim(), "0");
});
