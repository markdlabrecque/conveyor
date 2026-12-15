// Intent: the project-setup piece's done-when, on real Docker and the real npm registry: a sample with real npm
// dependencies passes `project check`; a second run installs from the package cache; a ticket that adds a package
// follows the plan's dependency_fetch answer (fetch-only: registries open, install scripts off, then build scripts
// with no network, config files from the base commit; stop: needs_person naming the packages); during the fetch
// another host is refused; gates reach nothing; a service's memory limit is settable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkProject, command, environment, formatCheck, project } from "@foundry/kernel";
import { DockerExecutor } from "@foundry/sandbox";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { docker, manifest, outputs, reason, runGraph, sandbox, useEnvironment } from "./support.ts";

const PROBE = `fetch("https://registry.npmjs.org/", { signal: AbortSignal.timeout(5000) }).then(() => "network", () => "offline")
  .then((seen) => require("fs").writeFileSync(__dirname + "/marker", seen));\n`;
const PROBE_PACKAGE = JSON.stringify({ name: "probe", version: "1.0.0", scripts: { postinstall: "node probe.js" } });

/** A package.json and the lockfile npm writes for it from the real registry. */
function manifestAndLock(dependencies: { [name: string]: string }, files: { [path: string]: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "foundry-lock-"));
  write(dir, { ...files, "package.json": JSON.stringify({ name: "app", version: "1.0.0", dependencies }) });
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, stdio: "ignore" });
  return { "package.json": readFileSync(join(dir, "package.json"), "utf8"), "package-lock.json": readFileSync(join(dir, "package-lock.json"), "utf8") };
}

function npmApp(gates: { name: string; run: string }[]) {
  const dir = mkdtempSync(join(tmpdir(), "foundry-npm-app-"));
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, {
    ...manifestAndLock({ "is-odd": "3.0.1" }),
    "check.test.js": 'const { test } = require("node:test"); test("odd", () => { if (!require("is-odd")(3)) throw new Error("3 is odd"); });\n',
    ".gitignore": "node_modules\n",
  });
  commitAll(dir, "chore: start");
  const env = environment("node-24", { image: "node:24-slim", setup: ["npm ci --prefer-offline"], egress: ["npm"], limits: { cpus: 2, memoryMb: 2048, pids: 512 } });
  return { env, project: project("npm-app", { repo: dir, environment: "node-24", gates, workflow: "w" }) };
}

const options = (dir: string) => ({ dir, rounds: 3 });

test("a sample with real npm dependencies passes the check, and a second run installs from the cache", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "foundry-cache-"));
  const executor = new DockerExecutor({ cacheDir });
  const { env, project } = npmApp([{ name: "test", run: "node --test" }, { name: "style", run: "true" }]);
  const dir = mkdtempSync(join(tmpdir(), "foundry-check-"));

  const first = await checkProject({ executor, project, environment: env, id: `check-a-${process.pid}`, ...options(dir) });
  assert.equal(first.ready, true, formatCheck(first));
  assert.equal(first.cache, "filled");
  assert.ok(first.setupRequests! > 0, "the first setup reached the registry");
  assert.deepEqual(first.gates.map((g) => [g.name, g.rounds.length, g.failing, g.varying, g.network]), [["test", 3, false, false, []], ["style", 3, false, false, []]]);
  assert.ok(first.gates[0]!.rounds.every((r) => r.peakMb !== null && r.peakMb > 0), "peak memory was read");

  const second = await checkProject({ executor, project, environment: env, id: `check-b-${process.pid}`, ...options(dir) });
  assert.equal(second.ready, true, formatCheck(second));
  assert.equal(second.cache, "hit");
  assert.equal(second.setupRequests, 0, "nothing was fetched from the registry");
  assert.match(formatCheck(second), /package cache hit, 0 registry requests/);
});

test("a project is not ready when a gate fails, varies or tries the network; no run can reach it", async () => {
  const executor = new DockerExecutor({ cacheDir: mkdtempSync(join(tmpdir(), "foundry-cache-")) });
  const { env, project } = npmApp([
    { name: "fails", run: "exit 3" },
    // Passes the first time and fails after: the flag file stays in the container.
    { name: "varies", run: "test ! -e /tmp/flag; code=$?; touch /tmp/flag; exit $code" },
    { name: "online", run: 'node -e \'fetch("https://registry.npmjs.org/").then(() => process.exit(0), () => process.exit(1))\'' },
  ]);
  const report = await checkProject({ executor, project, environment: env, id: `check-c-${process.pid}`, dir: mkdtempSync(join(tmpdir(), "foundry-check-")) });
  assert.equal(report.ready, false);
  const by = Object.fromEntries(report.gates.map((g) => [g.name, g]));
  assert.deepEqual([by.fails!.failing, by.fails!.varying], [true, false]);
  assert.deepEqual([by.varies!.failing, by.varies!.varying], [false, true]);
  assert.deepEqual([by.online!.failing, by.online!.network], [true, ["registry.npmjs.org"]]);
  assert.match(formatCheck(report), /not ready$/);
});

test("foundry project check exits 1 when not ready and 0 when ready", () => {
  const box = sandbox();
  const gate = (run: string) => `import { project } from "@foundry/kernel";\nexport default project("greeter", { repo: "../greeter", environment: "node-24", gates: [{ name: "g", run: ${JSON.stringify(run)} }], workflow: "fix-and-test" });\n`;
  useEnvironment(box, { image: "node:24-slim" }, { "factory/projects/greeter.ts": gate("exit 1") });
  const bad = box.cli(["project", "check", "greeter"], { FOUNDRY_EXECUTOR: "docker" });
  assert.equal(bad.code, 1, bad.err);
  assert.match(bad.out, /gate g: FAILS/);
  useEnvironment(box, { image: "node:24-slim" }, { "factory/projects/greeter.ts": gate("true") });
  const good = box.cli(["project", "check", "greeter"], { FOUNDRY_EXECUTOR: "docker" });
  assert.equal(good.code, 0, good.err);
  assert.match(good.out, /\nready\n$/);
});

/** A step that writes the project's new dependencies: a real registry package, and a local one with an install script. */
function addPackage(extra: { [path: string]: string } = {}) {
  const files = {
    ...manifestAndLock({ "is-odd": "3.0.1", probe: "file:vendor/probe" }, { "vendor/probe/package.json": PROBE_PACKAGE, "vendor/probe/probe.js": PROBE }),
    "vendor/probe/package.json": PROBE_PACKAGE, "vendor/probe/probe.js": PROBE, ...extra,
  };
  return Object.entries(files).map(([path, text]) =>
    `mkdir -p "$(dirname ${path})" && printf '%s' '${Buffer.from(text).toString("base64")}' | base64 -d > ${path}`).join(" && ");
}

test("a ticket that adds a package: only the registry is open, its install script waits for no network, and its config is the base commit's", async () => {
  const box = sandbox();
  useEnvironment(box, { image: "node:24-slim", egress: [] });
  const run = runGraph(box, {
    // The .npmrc is the kind of file that could send the fetch to another registry.
    implement: command(`${addPackage({ ".npmrc": "registry=https://example.com/\n" })}`, { timeout: "2m" }),
    after: command("ls .npmrc 2>&1; cat vendor/probe/marker; echo; node -e 'console.log(require(\"is-odd\")(3))'", { timeout: "2m" }),
  });
  assert.equal(run.state, "delivered", `${run.err} ${await reason(box, run.id)}`);
  const out = await outputs(box, run.id);
  assert.deepEqual(out.after!.output.split("\n"), ["ls: cannot access '.npmrc': No such file or directory", "offline", "true"]);
  const log = readFileSync(join(box.data, "runs", run.id, "egress.log"), "utf8");
  assert.match(log, /"host":"registry\.npmjs\.org","port":443,"allowed":true/);
  assert.doesNotMatch(log, /example\.com/);
  assert.equal(readFileSync(join(box.data, "runs", run.id, "egress.log"), "utf8").includes('"allowed":true'), true);
  assert.ok(manifest(box, run.id));
});

test("a tampered lockfile cannot send the fetch to another host: it is refused", async () => {
  const box = sandbox();
  useEnvironment(box, { image: "node:24-slim", egress: [] });
  const tampered = manifestAndLock({ "is-odd": "3.0.1" });
  const lock = JSON.parse(tampered["package-lock.json"]) as { packages: { [p: string]: { resolved?: string } } };
  lock.packages["node_modules/is-odd"]!.resolved = "https://example.com/is-odd-3.0.1.tgz";
  tampered["package-lock.json"] = JSON.stringify(lock);
  const write64 = Object.entries(tampered).map(([path, text]) => `printf '%s' '${Buffer.from(text).toString("base64")}' | base64 -d > ${path}`).join(" && ");
  const run = runGraph(box, { implement: command(write64, { timeout: "2m" }) });
  assert.equal(run.state, "failed", run.err);
  assert.match(await reason(box, run.id), /fetching packages with/);
  const log = readFileSync(join(box.data, "runs", run.id, "egress.log"), "utf8");
  assert.match(log, /"host":"example\.com","port":443,"allowed":false/);
  assert.doesNotMatch(log, /"host":"example\.com"[^\n]*"allowed":true/);
});

test("with the stop answer, a ticket that adds a package ends needs_person and names the packages", async () => {
  const box = sandbox();
  useEnvironment(box, { image: "node:24-slim" }, {
    "factory/projects/greeter.ts": `import { project } from "@foundry/kernel";\nexport default project("greeter", { repo: "../greeter", environment: "node-24", dependencies: "stop", gates: [{ name: "t", run: "true" }], workflow: "fix-and-test" });\n`,
  });
  const run = runGraph(box, { implement: command(addPackage(), { timeout: "2m" }), never: command("echo reached", { timeout: "1m" }) });
  assert.equal(run.state, "needs_person", run.err);
  assert.match(await reason(box, run.id), /^dependencies changed: adds .*is-odd 3\.0\.1/);
  assert.equal((await outputs(box, run.id)).never, undefined);
});

test("a service's memory limit is settable, and is 2048 MiB when it is not", async (t) => {
  const box = sandbox();
  const runId = `memory-${process.pid}`;
  const spec = {
    runId, dir: join(box.data, "runs", runId), repo: join(box.base, "greeter"), baseCommit: git(join(box.base, "greeter"), "rev-parse", "HEAD"),
    environment: environment("node-24", {
      image: "node:24-slim",
      services: [{ name: "small", image: "busybox:1.37", command: ["sleep", "600"], memoryMb: 64 }, { name: "plain", image: "busybox:1.37", command: ["sleep", "600"] }],
    }),
  };
  mkdirSync(spec.dir, { recursive: true });
  const workspace = await new DockerExecutor().prepare(spec);
  t.after(() => workspace.dispose());
  const limit = (name: string) => Number(docker("inspect", "--format", "{{.HostConfig.Memory}}", `foundry-${runId}-${name}`));
  assert.deepEqual([limit("small"), limit("plain")], [64 * 1048576, 2048 * 1048576]);
});
