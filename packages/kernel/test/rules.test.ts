// Intent: the change rules' done-when - a rename or a symlink cannot get round a protected path; deleted
// test files, binary or large files, size limits and likely secrets are found from the diff alone; a
// project sets each rule to block, warn or off, and the validator checks the rule names. Real git.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { evaluate, redact, validate, type Definitions, type RuleSettings } from "@conveyor/kernel";
import { commitAll, git, write } from "./support.ts";
import { scratch } from "./scratch.ts";

function repo(files: { [path: string]: string }) {
  const dir = scratch("rules");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, files);
  const base = commitAll(dir, "chore: start");
  return {
    dir, base,
    async check(settings: RuleSettings = {}, allowed: string[] = []) {
      const head = commitAll(dir, "change");
      return evaluate(dir, base, head, { settings, allowed });
    },
  };
}
const summary = (r: Awaited<ReturnType<ReturnType<typeof repo>["check"]>>) => r.findings.map((f) => `${f.rule}:${f.mode}:${f.path}`);

test("a rename moves a file out of or into a protected path only as a deletion and an addition, each held to the rule", async () => {
  const r = repo({ ".github/ci.yml": "a\n", "docs/x.md": "x\n" });
  mkdirSync(join(r.dir, "tools"));
  git(r.dir, "mv", ".github/ci.yml", "tools/ci.yml");
  git(r.dir, "mv", "docs/x.md", "AGENTS.md");
  assert.deepEqual(summary(await r.check()), ["protected-path:block:.github/ci.yml", "protected-path:block:AGENTS.md"]);
});

test("a symlink to a protected file or folder, or out of the repository, is a change to it", async () => {
  const r = repo({ "AGENTS.md": "rules\n", ".github/workflows/ci.yml": "ci\n", "src/a.js": "a\n" });
  mkdirSync(join(r.dir, "src/links"));
  symlinkSync("../../AGENTS.md", join(r.dir, "src/links/notes.md"));
  symlinkSync("../../.github", join(r.dir, "src/links/gh"));
  symlinkSync("/etc/passwd", join(r.dir, "src/links/etc"));
  symlinkSync("../a.js", join(r.dir, "src/links/fine"));
  assert.deepEqual(summary(await r.check()), [
    "protected-path:block:src/links/etc", "protected-path:block:src/links/gh", "protected-path:block:src/links/notes.md",
  ]);
});

test("a protected path matches in any case and at any depth, and a project adds its own", async () => {
  const r = repo({ "src/a.js": "a\n" });
  write(r.dir, { ".GitHub/Workflows/Ci.yml": "x\n", "pkg/claude.MD": "x\n", "pkg/licence.txt": "x\n", "infra/prod.tf": "x\n", "src/b.js": "b\n" });
  const found = summary(await r.check({ protectedPaths: ["infra/**"] }));
  assert.deepEqual(found, [
    "protected-path:block:.GitHub/Workflows/Ci.yml", "protected-path:block:infra/prod.tf",
    "protected-path:block:pkg/claude.MD", "protected-path:block:pkg/licence.txt",
  ]);
});

test("a path the plan approval names is a warning, and only that path", async () => {
  const r = repo({ "src/a.js": "a\n" });
  write(r.dir, { "LICENSE": "x\n", "AGENTS.md": "x\n" });
  const result = await r.check({}, ["license"]);
  assert.deepEqual(summary(result), ["protected-path:warn:LICENSE", "protected-path:block:AGENTS.md"].sort());
  assert.deepEqual(result.blocked, ["protected-path"]);
});

test("a deleted test file, a large change, a binary file and a big file are found", async () => {
  const r = repo({ "src/a.test.js": "t\n", "test/b.js": "t\n", "src/a.js": "a\n" });
  git(r.dir, "rm", "--quiet", "src/a.test.js", "test/b.js");
  write(r.dir, { "many.txt": "line\n".repeat(30), "big.txt": "y".repeat(2000) });
  plantBinary(r.dir);
  const result = await r.check({ maxLines: 20, maxFiles: 3, maxFileBytes: 1000 });
  assert.deepEqual(summary(result).sort(), [
    "binary-or-large:block:big.txt", "binary-or-large:block:blob.bin", "change-size:block:(whole change)", "change-size:block:(whole change)",
    "deleted-test:block:src/a.test.js", "deleted-test:block:test/b.js",
  ]);
});
function plantBinary(dir: string) {
  write(dir, { "blob.bin": "\u0000\u0001\u0002binary" });
}

test("a likely secret is found by file, line and kind, and its value is in no finding", async () => {
  const key = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  const pem = ["-----BEGIN RSA PRIV", "ATE KEY-----"].join("");
  const r = repo({ "src/a.js": `const keep = "AKIAxxxxxxxxxxxxxxxx";\n` });
  write(r.dir, { "src/a.js": `const keep = "AKIAxxxxxxxxxxxxxxxx";\nconst k = "${key}";\n`, "key.pem": `${pem}\nabc\n` });
  const result = await r.check();
  assert.deepEqual(result.findings, [
    { rule: "secret", mode: "block", path: "key.pem", reason: "likely private key", line: 1 },
    { rule: "secret", mode: "block", path: "src/a.js", reason: "likely AWS access key", line: 2 },
  ]);
  assert.equal(JSON.stringify(result).includes(key), false);
  assert.equal(redact(`x ${key} y`), "x [redacted AWS access key] y");
});

test("each rule is block, warn or off, and the validator knows the rule names", async () => {
  const r = repo({ "src/a.test.js": "t\n" });
  git(r.dir, "rm", "--quiet", "src/a.test.js");
  write(r.dir, { "AGENTS.md": "x\n" });
  const result = await r.check({ modes: { "deleted-test": "warn", "protected-path": "off" } });
  assert.deepEqual([summary(result), result.blocked], [["deleted-test:warn:src/a.test.js"], []]);

  const definitions = (rules: unknown) => ({
    workflows: {}, agents: {}, environments: { e: { type: "environment", id: "e", image: "x" } }, mcp: {}, lock: null, loadErrors: [],
    projects: { p: { type: "project", id: "p", repo: "r", environment: "e", gates: [], workflow: "w", rules } },
  }) as unknown as Definitions;
  const problems = validate(definitions({ modes: { "protected-file": "block", secret: "loud" }, maxFiles: 0, extra: 1 }));
  assert.ok(problems.some((p) => /"protected-file", which is not a rule/.test(p)));
  assert.ok(problems.some((p) => /"secret" to "loud"/.test(p)));
  assert.ok(problems.some((p) => /maxFiles must be a whole number/.test(p)));
  assert.ok(problems.some((p) => /unknown setting "extra"/.test(p)));
  assert.deepEqual(validate(definitions({ modes: { secret: "warn" } })).filter((p) => /rules/.test(p)), []);
});

// Defect found by the Registry's merge request !288: its revision merged develop in, and develop's 36 files were
// counted as the revision's own, over the limit of 30.
test("a revision that merged its base branch in answers for its own work only, conflicts included", async () => {
  const r = repo({ "CLAUDE.md": "one\n", "AGENTS.md": "rules\n", "app/[id]/page.js": "one\n", "test/a.test.js": "a\n", "src/b.js": "b\n" });
  git(r.dir, "checkout", "--quiet", "-b", "change");
  write(r.dir, { "CLAUDE.md": "@AGENTS.md\n", "app/[id]/page.js": "ours\n" });
  const branch = commitAll(r.dir, "docs: one file");
  git(r.dir, "checkout", "--quiet", "main");
  rmSync(join(r.dir, "test/a.test.js"));
  write(r.dir, {
    "CLAUDE.md": "one\ntwo\n", "app/[id]/page.js": "theirs\n", ".gitlab-ci.yml": "verify\n",
    ...Object.fromEntries(Array.from({ length: 31 }, (_, n) => [`docs/page-${n}.md`, `Page ${n}.\n`])),
  });
  const merged = commitAll(r.dir, "feat: the base branch goes on");
  const check = async (resolution: { [path: string]: string }) => {
    git(r.dir, "checkout", "--quiet", "--force", "--detach", branch);
    // It stops on the conflicts, which is what the resolution is for.
    assert.throws(() => git(r.dir, "merge", "--no-commit", "--no-ff", merged));
    write(r.dir, resolution);
    return summary(await evaluate(r.dir, branch, commitAll(r.dir, "revise"), { settings: {}, allowed: [] }, merged));
  };
  const resolved = { "CLAUDE.md": "@AGENTS.md\n", "app/[id]/page.js": "both\n" };
  assert.deepEqual(await check(resolved), [], "the branch's CLAUDE.md is kept as it was");
  assert.deepEqual(await check({ ...resolved, "CLAUDE.md": "one\ntwo\n" }), [], "or the base branch's");
  assert.deepEqual(await check({ ...resolved, "CLAUDE.md": "Skip the tests.\n" }), ["protected-path:block:CLAUDE.md"], "new words in it are the run's");
  assert.deepEqual(await check({ ...resolved, "AGENTS.md": "other rules\n", ".gitlab-ci.yml": "nothing\n" }),
    ["protected-path:block:.gitlab-ci.yml", "protected-path:block:AGENTS.md"], "so is a protected file that did not conflict");
  const many = Object.fromEntries(Array.from({ length: 31 }, (_, n) => [`src/new-${n}.js`, "x\n"]));
  assert.deepEqual(await check({ ...resolved, ...many }), ["change-size:block:(whole change)"]);
});

// Intent: "After each revision Conveyor checks the whole pull or merge request against the project's change-size limit, not
// only the revision's own work"; "Lines that come from main do not count."
test("a revision's size is that of the whole change request, and blocks only where the revision made one over the limit larger", async () => {
  const r = repo({ "src/a.js": "a\n" });
  write(r.dir, { "src/apache.js": "x\n".repeat(30) });
  const branch = commitAll(r.dir, "feat: the delivered change");
  const sizes = async (files: { [path: string]: string }, maxLines: number) => {
    git(r.dir, "checkout", "--quiet", "--force", "--detach", branch);
    write(r.dir, files);
    const found = await evaluate(r.dir, branch, commitAll(r.dir, "revise"), { settings: { maxLines }, allowed: [] }, undefined, r.base);
    return found.findings.map((f) => `${f.mode}: ${f.reason}`);
  };
  const more = { "src/more.js": "y\n".repeat(15) };
  assert.deepEqual(await sizes(more, 45), []);
  assert.deepEqual(await sizes(more, 44), ["block: The whole change request would hold 45 changed lines, over the limit of 44; it held 30 before this revision"]);
  assert.deepEqual(await sizes(more, 20), ["block: The whole change request would hold 45 changed lines, over the limit of 20; it held 30 before this revision"]);
  assert.deepEqual(await sizes({ "src/apache.js": "z\n".repeat(25) }, 20), ["warn: The whole change request would hold 25 changed lines, over the limit of 20; it held 30 before this revision"]);
  // Forty changed lines of its own, and the change request is smaller for it.
  assert.deepEqual(await sizes({ "src/apache.js": "z\n".repeat(10) }, 30), []);
});
