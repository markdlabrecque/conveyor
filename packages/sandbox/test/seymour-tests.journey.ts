// Intent: a bug (FOUN-83). Seymour's backup tests need Docker, which a run's container has not, so its test gate failed
// at baseline, stopped before every later test file, and excused any later failure. Here Seymour's own test gate and
// environment run, in a real run container, on a crate with a test that needs Docker and a later one that a change
// breaks: the later test alone must be charged to the change.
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
  const environments = fileURLToPath(new URL("../../../factory/environments/", import.meta.url));
  // Built here first, where a first build has the time it needs; the run below then finds every layer.
  execFileSync("docker", ["buildx", "build", "--builder", "default", "--provenance=false", "-"], {
    input: readFileSync(join(environments, "seymour.Dockerfile")), stdio: ["pipe", "ignore", "inherit"],
  });
  const { gates } = (await import("../../../factory/projects/seymour.ts")).default as unknown as { gates: GateCommand[] };

  const box = sandbox();
  copyFileSync(join(environments, "seymour.Dockerfile"), join(box.factory, "factory/environments/seymour.Dockerfile"));
  write(box.factory, {
    "factory/environments/node.ts": `import { environment } from "@conveyor/kernel";\nexport default environment("node-24", { dockerfile: "seymour.Dockerfile" });\n`,
    "factory/projects/greeter.ts": `import { project } from "@conveyor/kernel";\nexport default project("greeter", ${JSON.stringify({
      repo: "../greeter", environment: "node-24", workflow: "fix-and-test", gates: gates.filter((g) => g.name === "test"),
    })});\n`,
  });
  commitAll(box.factory, "chore: use Seymour's test gate");
  const greeter = join(box.base, "greeter");
  write(greeter, {
    ".gitignore": "/target\n",
    "Cargo.toml": '[package]\nname = "seymour"\nversion = "0.1.0"\nedition = "2024"\n\n[lib]\nname = "app"\n',
    "Cargo.lock": 'version = 4\n\n[[package]]\nname = "seymour"\nversion = "0.1.0"\n',
    "src/lib.rs": lib('format!("{page} - Seymour")'),
    // As tests/support/mod.rs of Seymour asks for Docker.
    "tests/backup.rs": `#[test]
fn a_restore_brings_back_changed_writing() {
    let Ok(_) = std::process::Command::new("docker").arg("ps").output() else {
        unreachable!("docker is needed for these tests")
    };
}
`,
    "tests/pages.rs": `#[test]
fn a_page_names_the_site() {
    assert_eq!(app::title("About"), "About - Seymour");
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
  assert.deepEqual(verify.failingTests.map((f) => f.test), ["seymour::pages > a_page_names_the_site"]);
  assert.deepEqual(verify.preexistingTests.map((f) => f.test), ["seymour::backup > a_restore_brings_back_changed_writing"]);
});
