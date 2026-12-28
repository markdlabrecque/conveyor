// Intent: the sandbox's done-when "a run's command step executes in its own
// container" and "no credential, host path or Docker socket is visible inside";
// the plan's hardened work container, host-side clone with remotes removed,
// host-side fetch out, teardown that always runs, and environment definitions
// by Dockerfile or reference with services and setup commands.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { command, gate, human } from "@conveyor/kernel";
import { CLAUDE_CODE_VERSION, DockerExecutor, PI_EXTENSION_DIR, PI_NODE_DIR } from "@conveyor/sandbox";
import { NODE_IMAGE } from "../src/images.ts";
import { git, runsIn } from "../../kernel/test/support.ts";
import { DOCKER, manifest, objects, outputs, reason, runGraph, sandbox, step, useEnvironment } from "./support.ts";

const CANARY = "conveyor-canary-4be1c0d7";

test("a command step runs in a hardened container that sees no credential, host path or socket", async () => {
  const box = sandbox();
  const run = runGraph(box, {
    who: step('echo "$(id -u) $(cat /proc/sys/kernel/hostname)"; grep -E "^(CapEff|CapBnd|NoNewPrivs)" /proc/self/status'),
    limits: step("cat /sys/fs/cgroup/pids.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max"),
    socket: step("ls /var/run/docker.sock /run/docker.sock 2>&1; true"),
    // The canary is split so that the search does not find its own words.
    secrets: step(`env; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'; grep -rsl "${CANARY.slice(0, 8)}""${CANARY.slice(8)}" /etc /home /tmp /workspace /run; true`),
    mounts: step("cat /proc/self/mountinfo"),
    repo: step("git remote; git log --format=%s; git for-each-ref --format='%(refname)'"),
    claude: step("claude --version"),
    change: step("echo 'Titles are trimmed.' > CHANGES.md; (sleep 600 >/dev/null 2>&1 &)"),
    after: step("cat CHANGES.md; for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f; echo; done"),
    mask: step("umask; touch masked; stat -c %a masked"),
  }, { ANTHROPIC_API_KEY: CANARY, CLAUDE_CODE_OAUTH_TOKEN: CANARY, CONVEYOR_CANARY: CANARY });
  assert.equal(run.state, "delivered", run.err);
  const out = await outputs(box, run.id);

  const who = out.who!.output;
  assert.match(who, /^1000 conveyor$/m);
  assert.match(who, /CapEff:\s+0000000000000000/);
  assert.match(who, /CapBnd:\s+0000000000000000/);
  assert.match(who, /NoNewPrivs:\s+1/);
  assert.equal(out.limits!.output, "512\n2147483648\n200000 100000");
  assert.equal(out.socket!.output.match(/No such file/g)?.length, 2);
  assert.doesNotMatch(out.secrets!.output, new RegExp(CANARY));
  assert.match(out.secrets!.output, /^HOME=\/home\/conveyor$/m);
  // The workspace is a volume; the only other mounts from outside are Docker's own name files.
  const bound = out.mounts!.output.split("\n").map((l) => l.split(" ")).filter((f) => f[3] !== "/").map((f) => f[4]!)
    .filter((target) => !/^\/(proc|sys|dev)(\/|$)/.test(target));
  assert.deepEqual(bound.sort(), ["/etc/hostname", "/etc/hosts", "/etc/resolv.conf", "/workspace"]);
  assert.doesNotMatch(out.mounts!.output, new RegExp(box.base));
  assert.equal(out.repo!.output, ["chore: start", "refs/conveyor/base", "refs/conveyor/steps/1", "refs/conveyor/steps/2",
    "refs/conveyor/steps/3", "refs/conveyor/steps/4", "refs/conveyor/steps/5"].join("\n"));
  assert.ok(out.claude!.output.startsWith(`${CLAUDE_CODE_VERSION} `), out.claude!.output);
  assert.match(out.after!.output, /Titles are trimmed\./);
  assert.doesNotMatch(out.after!.output, /sleep 600/, "a process a step left behind ended with the step");
  assert.equal(out.mask!.output, "0022\n644", "a file a step creates is writable only by its owner");

  // The results came out to a bare repository here, and the project's own was not touched.
  const host = join(box.data, "runs", run.id, "repo.git");
  assert.equal(git(host, "show", "refs/conveyor/steps/9:CHANGES.md"), "Titles are trimmed.");
  assert.equal(git(join(box.base, "greeter"), "for-each-ref", "--format=%(refname)"), "refs/heads/main");
  // The run is pinned to an image by digest and to the Claude Code inside it.
  const { image, claudeCode } = await manifest(box, run.id);
  assert.match(image!, /^sha256:[0-9a-f]{64}$/);
  assert.equal(claudeCode, CLAUDE_CODE_VERSION);
  assert.deepEqual(objects(run.id), []);
});

// Intent: the rename of Foundry to Conveyor - a run that carries the old name goes on. It is pinned to an image
// built before the rename, which is stood in by one with that image's mark, git and home folder.
test("a run pinned to an image from before the rename goes on where this code looks for its home and Pi", { timeout: 600_000 }, async (t) => {
  const box = sandbox();
  const before = execFileSync("docker", ["build", "--quiet", "--label", "foundry.owned=1", "-"], {
    encoding: "utf8",
    input: `FROM ${NODE_IMAGE}\nRUN apt-get update && apt-get install -y --no-install-recommends git && mkdir -p /workspace /home/foundry && chown 1000:1000 /workspace /home/foundry\n`,
  }).trim();
  t.after(() => void spawnSync("docker", ["image", "rm", before]));
  const repo = join(box.base, "greeter");
  const id = "r-before-rename";
  const workspace = await new DockerExecutor().prepare({
    runId: id, dir: join(box.data, "runs", id), repo, baseCommit: git(repo, "rev-parse", "HEAD"), image: before,
    environment: { type: "environment", id: "node-24", image: "node:24-slim" },
  } as never);
  t.after(() => workspace.dispose());
  const found = await workspace.run(`echo kept > "$HOME/seen" && cat "$HOME/seen" && test -x ${PI_NODE_DIR}/node && test -f ${PI_EXTENSION_DIR}/index.ts`, AbortSignal.timeout(60_000));
  assert.equal(found.exitCode, 0, found.output);
  assert.equal(found.output.trim(), "kept");

  // A rollback to the version that reads both names looks under the old one, in the image just built.
  const old = await workspace.run(`test -x /opt/foundry-pi/bin/node && test -f /opt/foundry-pi/node_modules/pi-claude-subscription/index.ts && echo back > /home/foundry/back && cat "$HOME/back"`, AbortSignal.timeout(60_000));
  assert.equal(old.output.trim(), "back", old.output);
});

// Defect found by the Affinity Client Registry's first project check: its tests commit with `git -c user.name=...` and
// got Conveyor's name, because the container set GIT_AUTHOR_NAME, which outranks -c.
test("a step's commits are Conveyor's by default and the author a command names wins", async () => {
  const box = sandbox();
  const run = runGraph(box, {
    plain: step("git commit --allow-empty -qm a && git log -1 --format=%an'|'%ae"),
    named: step("git -c user.name=Ada -c user.email=ada@example.com commit --allow-empty -qm b && git log -1 --format=%an'|'%ae"),
  });
  assert.equal(run.state, "delivered", run.err);
  const out = await outputs(box, run.id);
  assert.equal(out.plain!.output, "Conveyor|conveyor@localhost");
  assert.equal(out.named!.output, "Ada|ada@example.com");
});

test("a step over its timeout and a failed setup both end the run and leave nothing", async () => {
  const box = sandbox();
  const slow = runGraph(box, { build: command("sleep 600", { timeout: "2s" }) });
  assert.equal(slow.state, "failed");
  assert.match(await reason(box, slow.id), /could not run/);
  assert.deepEqual(objects(slow.id), []);

  useEnvironment(box, { image: "node:24-slim", setup: ["echo no lockfile; exit 7"] });
  const broken = runGraph(box, { build: step("true") });
  assert.equal(broken.state, "failed");
  assert.match(await reason(box, broken.id), /setup command "echo no lockfile; exit 7" exited 7: no lockfile/);
  assert.deepEqual(objects(broken.id), []);
});

test("a run that waits for a person keeps its tree, and setup only ever sees the base commit", async () => {
  const box = sandbox();
  useEnvironment(box, { image: "node:24-slim", setup: ["test -e CHANGES.md && echo changed > /home/conveyor/seen || echo base > /home/conveyor/seen"] });
  const run = runGraph(box, {
    change: step("echo 'Titles are trimmed.' > CHANGES.md"),
    protect: human("Ship it?", { timeout: "1h" }),
    after: step("cat /home/conveyor/seen CHANGES.md"),
  });
  assert.equal(run.state, "waiting");
  assert.deepEqual(objects(run.id), [], "nothing is left running while the run waits");
  const answered = box.cli(["gate", "answer", run.id, "protect", "--choice", "approve"], DOCKER);
  assert.equal(runsIn(answered.out)[0]?.state, "delivered", answered.err + answered.out);
  assert.equal((await outputs(box, run.id)).after!.output, "base\nTitles are trimmed.");
});

test("an environment built from a Dockerfile runs with its service", async () => {
  const box = sandbox();
  useEnvironment(box, {
    dockerfile: "tools.Dockerfile",
    services: [{
      name: "db", image: "node:24-slim",
      command: ["node", "-e", "require('http').createServer((q, r) => r.end('rows')).listen(5432)"],
      ready: `node -e "fetch('http://127.0.0.1:5432').then(() => process.exit(0), () => process.exit(1))"`,
    }],
  }, { "factory/environments/tools.Dockerfile": "FROM node:24-slim\nRUN echo built > /etc/conveyor-tools\n" });
  const run = runGraph(box, { ask: step(`cat /etc/conveyor-tools; node -e "fetch('http://db:5432').then(async (r) => console.log(await r.text()))"`) });
  assert.equal(run.state, "delivered", run.err);
  assert.equal((await outputs(box, run.id)).ask!.output, "built\nrows");
  assert.deepEqual(objects(run.id), []);
});

test("a Postgres service gives both runs of a gate the same rows", async () => {
  const dockerfile = "FROM node:24-slim\nRUN apt-get update && apt-get install -y --no-install-recommends postgresql-client && rm -rf /var/lib/apt/lists/*\n";
  // Pulled and built here first, where a first build has the time it needs; the run below then finds every layer.
  execFileSync("docker", ["pull", "postgres:18-alpine"], { stdio: ["ignore", "ignore", "inherit"] });
  execFileSync("docker", ["buildx", "build", "--builder", "default", "--provenance=false", "-"], { input: dockerfile, stdio: ["pipe", "ignore", "inherit"] });
  const box = sandbox();
  useEnvironment(box, {
    dockerfile: "pg.Dockerfile",
    services: [{
      name: "db", image: "postgres:18-alpine", env: { POSTGRES_PASSWORD: "test" }, ready: "pg_isready -h 127.0.0.1",
      data: "/var/lib/postgresql",
    }],
    setup: [`PGPASSWORD=test psql -h db -U postgres -c "create table t(n int); insert into t values (1)"`],
  }, { "factory/environments/pg.Dockerfile": dockerfile });
  // Each run of the gate adds a row and writes how many there are. The first run fails, so the gate runs again.
  const count = `PGPASSWORD=test psql -h db -U postgres -tA -c "insert into t values (2); select count(*) from t" | tail -1 >> counts.txt; ` +
    "[ -e flag ] || { touch flag; exit 1; }";
  const run = runGraph(box, {
    check: gate([{ name: "rows", run: count }], { timeout: "5m" }),
    after: step("cat counts.txt"),
  });
  assert.equal(run.state, "delivered", run.err);
  // Without the reset, the second run would count three.
  assert.equal((await outputs(box, run.id)).after!.output, "2\n2");
  assert.deepEqual(objects(run.id), []);
});
