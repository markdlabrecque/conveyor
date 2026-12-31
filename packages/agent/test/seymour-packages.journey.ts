// Intent: a bug. Seymour's agents were told that crate source is in the image's /opt/cargo, while a run's cargo fetch
// puts it in the container's home, so four planners reported that they could not read laravel-rust. Here an agent with
// the planner's tools looks in the folder it is told, in a real run container of Seymour's own environment, after its
// real setup; only the model API is played. Skipped where Seymour's clone is not on this computer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commitAll, write } from "../../kernel/test/support.ts";
import { run, sandbox } from "./support.ts";

const SEYMOUR = process.env.SEYMOUR_REPOSITORY ?? join(homedir(), ".config/infinitary/fleet/seymour");
/** A commit whose Cargo.lock holds laravel-rust 0.3.0. */
const COMMIT = "87560ba";
const show = (path: string) => execFileSync("git", ["show", `${COMMIT}:${path}`], { cwd: SEYMOUR, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] });
const present = existsSync(SEYMOUR) && (() => { try { show("Cargo.lock"); return true; } catch { return false; } })();

test("an agent that can only read finds laravel-rust's documentation in the folder Seymour's environment names", { skip: !present && "Seymour's clone is not here" }, async () => {
  const environments = fileURLToPath(new URL("../../../factory/environments/", import.meta.url));
  const { packages } = (await import("../../../factory/environments/seymour.ts")).default as unknown as { packages: string[] };
  const told = packages.map((p) => /^(\/\S+)\/<crate>-<version>/.exec(p)?.[1]).find(Boolean);
  assert.ok(told, "the environment names a folder of crates");

  const box = sandbox();
  for (const name of ["seymour.ts", "seymour.Dockerfile"]) copyFileSync(join(environments, name), join(box.factory, "factory/environments", name));
  const project = join(box.factory, "factory/projects/greeter.ts");
  writeFileSync(project, readFileSync(project, "utf8").replace('environment: "node-24"', 'environment: "seymour"'));
  commitAll(box.factory, "chore: use Seymour's environment");
  const greeter = join(box.base, "greeter");
  // The commit pins the Node of its day, and npm refuses any other than the image's.
  const node = /^FROM node:(\d+\.\d+\.\d+)/m.exec(readFileSync(join(environments, "seymour.Dockerfile"), "utf8"))?.[1];
  assert.ok(node, "the image names its Node");
  write(greeter, {
    ...Object.fromEntries(["Cargo.toml", "Cargo.lock", "package.json", "package-lock.json", "rust-toolchain.toml"].map((path) => [path, show(path)])),
    "package.json": show("package.json").replace(/("name": "node",\s*"version": ")[^"]+/, `$1${node}`),
    "src/lib.rs": "", "src/main.rs": "fn main() {}\n",
  });
  commitAll(greeter, "chore: take Seymour's packages");

  const ran = await run({
    box,
    spec: { tools: ["Read", "Grep", "Glob"] },
    turns: [
      { tool: "Glob", input: { pattern: `${told}/laravel-rust-0.3.0/docs/routing.md` } },
      { tool: "Grep", input: { pattern: "^# ", path: told.replace(/\/\*$/, ""), glob: "**/laravel-rust-0.3.0/docs/routing.md", output_mode: "content" } },
      { tool: "StructuredOutput", input: { summary: "Read." } },
    ],
  });
  assert.equal(ran.state, "delivered", ran.finished.error);
  assert.ok(JSON.stringify(ran.asked[0]!.body.system).includes(`${told}/<crate>-<version>`), "the agent is told the folder");
  // The tool results alone: the calls beside them name the same paths.
  const results = (ran.asked.at(-1)!.body.messages as { content: unknown }[]).flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((block) => block.type === "tool_result").map((block) => JSON.stringify(block.content));
  assert.match(results[0]!, /\/laravel-rust-0\.3\.0\/docs\/routing\.md/, "what Glob found");
  assert.match(results[1]!, /# Routing/, "what Grep read");
});
