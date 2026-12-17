// Intent: the agent step's goal: "a prompt file rendered as a strict template"
// and "pass the target repository's instruction files explicitly".
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { evaluate } from "@foundry/kernel";
import { commitAll, git, write } from "../../kernel/test/support.ts";
import { checks, instructions, readOnlyChecks, renderPrompt, sizeLimit } from "../src/prompt.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const input = {
  ticket: { id: "AG-2", title: "Trim spaces", labels: ["bug"] },
  inputs: { "plan.summary": "Collapse runs of spaces.", "verify": { failures: ["test"] } },
};

test("a prompt is filled from the ticket and what the step is given", () => {
  assert.equal(
    renderPrompt("{{ticket.id}} {{ticket.labels}}: {{plan.summary}} Failing: {{ verify.failures }}", input),
    'AG-2 ["bug"]: Collapse runs of spaces. Failing: ["test"]',
  );
});

test("a name the step is not given ends the prompt", () => {
  assert.throws(() => renderPrompt("Fix {{ticket.id}} after {{review.blocking}}", input), /"review\.blocking" has no value/);
});

// Intent: the first real run. The gates ran a test against the run's database while the agent, told of neither,
// reported that it could not run for want of one.
test("an agent is told the gate commands and the services beside it", () => {
  const text = checks(
    [{ name: "test", run: "DATABASE_URL=postgres://postgres:password@db:5432/laravel cargo test --locked --offline" }],
    [{ name: "db", image: "postgres:18-alpine" }],
  );
  assert.match(text, /^- test: DATABASE_URL=postgres:\/\/postgres:password@db:5432\/laravel cargo test --locked --offline$/m);
  assert.match(text, /running now, each reached by its name as the host: db \(postgres:18-alpine\)\./);
  assert.equal(checks([], []), "");
});

test("the instruction files come from the base commit, a linked one once", async (t) => {
  const dir = scratch("told");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet");
  write(repo, { "AGENTS.md": "Use tabs.\n", "sub/AGENTS.md": "Nested.\n" });
  symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
  const base = commitAll(repo, "chore: start");
  git(repo, "update-ref", "refs/foundry/base", base);
  write(repo, { "AGENTS.md": "Use spaces.\n" });
  commitAll(repo, "chore: change the instructions after the base");

  assert.deepEqual(await instructions(repo), {
    files: ["AGENTS.md"], text: "Instructions of the target repository, from its AGENTS.md:\n\nUse tabs.",
  });
});

// Intent: the first real run. The planner, which can only read, was told neither the gates nor the services, so its plan
// said to run docker compose, and the reviewer wrote that it could not read the framework's source.
test("an agent that can only read is told the gates, the services and where packages are, and that it runs none", () => {
  const text = readOnlyChecks(
    [{ name: "test", run: "DATABASE_URL=postgres://postgres:password@db:5432/laravel cargo test --locked --offline" }],
    [{ name: "db", image: "postgres:18-alpine" }],
    ["node_modules at the repository root", "/home/foundry/.cargo/registry/src, the source of the Rust crates"],
  );
  assert.match(text, /you cannot run commands or start anything/);
  assert.match(text, /^- test: DATABASE_URL=postgres:\/\/postgres:password@db:5432\/laravel cargo test --locked --offline$/m);
  assert.match(text, /db \(postgres:18-alpine\)\. Never plan to start them, for example with docker compose\./);
  assert.match(text, /^- \/home\/foundry\/\.cargo\/registry\/src, the source of the Rust crates$/m);
  assert.equal(readOnlyChecks([], [], []), "");
});

// Intent: "A Foundry run keeps within its change-size limit without dropping ticket items". The command an agent is told
// must count what the rule counts: new files, and a rename as both of its sides.
test("an agent that can run commands is told the size limit and a command that measures the change as the rule does", async (t) => {
  const limits = { maxFiles: 25, maxLines: 1000 };
  const text = sizeLimit(limits, { canRun: true, merging: false });
  assert.match(text, /at most 1000 changed lines .* in at most 25 files/);
  assert.match(text, /Never leave out, undo or shorten a part of what the ticket asks/);

  const dir = scratch("size");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "--quiet");
  write(dir, { "old.js": "1\n2\n3\n", "kept.js": "a\nb\n" });
  const base = commitAll(dir, "chore: start");
  git(dir, "update-ref", "refs/foundry/base", base);
  rmSync(join(dir, "old.js"));
  write(dir, { "new.js": "1\n2\n3\n" });
  commitAll(dir, "foundry: step 1");
  write(dir, { "kept.js": "a\nc\n", "added.js": "x\n" });
  const command = /`(git add .*)`/.exec(text)![1]!;
  assert.equal(execFileSync("sh", ["-c", command], { cwd: dir, encoding: "utf8" }).trim(), "4 files changed, 5 insertions(+), 4 deletions(-)");
  const found = await evaluate(dir, base, commitAll(dir, "foundry: step 2"), { settings: { maxFiles: 1, maxLines: 1 }, allowed: [] });
  assert.deepEqual(found.findings.map((f) => f.reason), ["4 files changed, over the limit of 1", "9 lines changed, over the limit of 1"]);

  assert.doesNotMatch(sizeLimit(limits, { canRun: false, merging: false }), /git add/);
  assert.doesNotMatch(sizeLimit(limits, { canRun: true, merging: true }), /git add/, "staging would mark conflicts resolved");
  assert.equal(sizeLimit(undefined, { canRun: true, merging: false }), "");
});
