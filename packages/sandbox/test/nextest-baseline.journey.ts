// Intent: a bug (FOUN-83). A project's tests that need Docker, which a run's container has not, made its test gate fail
// at baseline, stop before every later test file, and excuse any later failure. Here a nextest test gate and a made-up
// Rust environment (fixtures/rust-nextest.Dockerfile) run, in a real run container, on a crate with a test that needs
// Docker and a later one that a change breaks: the later test alone must be charged to the change.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gate, projectGates, type GateCommand } from "@conveyor/kernel";
import { commitAll, write } from "../../kernel/test/support.ts";
import { outputs, runGraph, sandbox, step } from "./support.ts";

const lib = (title: string) => `pub fn title(page: &str) -> String {\n    ${title}\n}\n`;

test("a test that a change breaks is charged to it, though tests that need Docker failed before", async () => {
  const dockerfile = fileURLToPath(new URL("./fixtures/rust-nextest.Dockerfile", import.meta.url));
  // Built here first, where a first build has the time it needs; the run below then finds every layer.
  execFileSync("docker", ["buildx", "build", "--builder", "default", "--provenance=false", "-"], {
    input: readFileSync(dockerfile), stdio: ["pipe", "ignore", "inherit"],
  });
  const testGate: GateCommand = {
    name: "test", run: "cargo nextest run --locked --offline --config-file /opt/conveyor/nextest.toml",
    report: { format: "junit", path: "target/nextest/default/junit.xml" },
  };

  const box = sandbox();
  copyFileSync(dockerfile, join(box.factory, "factory/environments/rust-nextest.Dockerfile"));
  write(box.factory, {
    "factory/environments/node.ts": `import { environment } from "@conveyor/kernel";\nexport default environment("node-24", { dockerfile: "rust-nextest.Dockerfile" });\n`,
    "factory/projects/greeter.ts": `import { project } from "@conveyor/kernel";\nexport default project("greeter", ${JSON.stringify({
      repo: "../greeter", environment: "node-24", workflow: "fix-and-test", gates: [testGate],
    })});\n`,
  });
  commitAll(box.factory, "chore: use a nextest test gate");
  const greeter = join(box.base, "greeter");
  write(greeter, {
    ".gitignore": "/target\n",
    "Cargo.toml": '[package]\nname = "bookshelf"\nversion = "0.1.0"\nedition = "2024"\n\n[lib]\nname = "app"\n',
    "Cargo.lock": 'version = 4\n\n[[package]]\nname = "bookshelf"\nversion = "0.1.0"\n',
    "src/lib.rs": lib('format!("{page} - Bookshelf")'),
    // A test that asks for Docker.
    "tests/backup.rs": `#[test]
fn a_restore_brings_back_changed_writing() {
    let Ok(_) = std::process::Command::new("docker").arg("ps").output() else {
        unreachable!("docker is needed for these tests")
    };
}
`,
    "tests/pages.rs": `#[test]
fn a_page_names_the_site() {
    assert_eq!(app::title("About"), "About - Bookshelf");
}
`,
  });
  commitAll(greeter, "chore: take a crate");

  const run = runGraph(box, {
    baseline: gate(projectGates, { record: "baseline", timeout: "2m" }),
    change: step(`cat > src/lib.rs <<'END'\n${lib("page.to_owned()")}END`),
    verify: gate(projectGates, { timeout: "2m" }),
  });
  const { verify } = await outputs(box, run.id) as unknown as { [step: string]: { failingTests: { test: string }[]; preexistingTests: { test: string }[] } };
  assert.ok(verify, run.err);
  assert.deepEqual(verify.failingTests.map((f) => f.test), ["bookshelf::pages > a_page_names_the_site"]);
  assert.deepEqual(verify.preexistingTests.map((f) => f.test), ["bookshelf::backup > a_restore_brings_back_changed_writing"]);
});
