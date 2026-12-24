// Intent: the project-setup piece's "the change request lists added and changed packages", and "memory limits
// settable per service" being validated.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { changedFolders, dependencyChanges, describeChanges, environment, missingPackages, validate, type Definitions } from "@conveyor/kernel";
import { commitAll, git, write } from "./support.ts";
import { scratch } from "./scratch.ts";

const lock = (packages: { [name: string]: string }) => JSON.stringify({
  lockfileVersion: 3,
  packages: { "": { name: "app" }, ...Object.fromEntries(Object.entries(packages).map(([name, version]) => [`node_modules/${name}`, { version }])) },
});

test("a lockfile that adds is-odd and moves is-number lists both", async () => {
  const dir = scratch("deps");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "package-lock.json": lock({ "is-number": "5.0.0", "left-pad": "1.3.0" }), "package.json": '{"dependencies":{"left-pad":"1.3.0"}}' });
  const base = commitAll(dir, "chore: start");
  write(dir, { "package-lock.json": lock({ "is-number": "6.0.0", "left-pad": "1.3.0", "is-odd": "3.0.1" }), "package.json": '{"dependencies":{"left-pad":"1.3.0","is-odd":"3.0.1"}}', "README.md": "x" });
  const head = commitAll(dir, "feat: add is-odd");
  const changes = await dependencyChanges(dir, base, head);
  assert.deepEqual(changes, { added: [{ name: "is-odd", version: "3.0.1" }], changed: [{ name: "is-number", from: "5.0.0", to: "6.0.0" }], removed: [] });
  assert.equal(describeChanges(changes), "adds is-odd 3.0.1; changes is-number 5.0.0 to 6.0.0");
});

test("a Cargo.lock and a composer.lock name their packages", async () => {
  const dir = scratch("deps");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "Cargo.lock": '[[package]]\nname = "serde"\nversion = "1.0.200"\n', "composer.lock": JSON.stringify({ packages: [{ name: "psr/log", version: "3.0.0" }] }) });
  const base = commitAll(dir, "chore: start");
  write(dir, {
    "Cargo.lock": '[[package]]\nname = "serde"\nversion = "1.0.210"\n\n[[package]]\nname = "itoa"\nversion = "1.0.0"\n',
    "composer.lock": JSON.stringify({ packages: [{ name: "psr/log", version: "3.0.0" }, { name: "monolog/monolog", version: "3.5.0" }] }),
  });
  const head = commitAll(dir, "feat: more");
  const changes = await dependencyChanges(dir, base, head);
  assert.deepEqual(changes.added.map((p) => p.name).sort(), ["itoa", "monolog/monolog"]);
  assert.deepEqual(changes.changed, [{ name: "serde", from: "1.0.200", to: "1.0.210" }]);
});

// Intent: "A Conveyor run whose plan names a package its offline run cannot install stops at planning and says which
// packages are missing." The names are those of Seymour #107's plan; vite was already in its lockfile.
test("of the packages a plan names as missing, only those no lockfile holds are missing", async () => {
  const dir = scratch("deps");
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, { "package-lock.json": lock({ vite: "7.1.3", tailwindcss: "4.1.12" }), "Cargo.lock": '[[package]]\nname = "serde"\nversion = "1.0.210"\n' });
  const head = commitAll(dir, "chore: start");
  const said = { missing_packages: ["@fontsource/instrument-sans", "vite", "@fontsource/instrument-serif", "serde", "@fontsource/instrument-sans"] };
  assert.deepEqual(await missingPackages(dir, head, said), ["@fontsource/instrument-sans", "@fontsource/instrument-serif"]);
  assert.deepEqual(await missingPackages(dir, head, { missing_packages: ["vite"] }), []);
  assert.deepEqual(await missingPackages(dir, head, { summary: "no list" }), []);
});

test("only manifests and lockfiles make a folder to fetch", () => {
  assert.deepEqual(changedFolders(["src/a.js", "package.json", "web/package-lock.json", "web/package.json", "Cargo.toml"]), [
    { ecosystem: "cargo", dir: "." }, { ecosystem: "npm", dir: "." }, { ecosystem: "npm", dir: "web" },
  ]);
});

test("a service's memory limit must be a whole number of MiB", () => {
  const defs = (memoryMb: number) => ({
    workflows: {}, agents: {}, projects: {}, mcp: {}, lock: null, loadErrors: [],
    environments: { e: environment("e", { image: "x", services: [{ name: "db", image: "postgres", memoryMb }] }) },
  }) as Definitions;
  assert.deepEqual(validate(defs(512)), []);
  assert.match(validate(defs(0.5)).join("\n"), /service "db" memoryMb must be a whole number of MiB/);
});

test("only valid npm names are installed by the network stage; a flag or URL is refused", async () => {
  const { installable, installCommand } = await import("../src/dependencies.ts");
  assert.equal(await installable("/nonexistent", "HEAD", ["yaml; rm -rf /"]), false);
  assert.equal(await installable("/nonexistent", "HEAD", ["--registry=http://evil"]), false);
  assert.equal(installCommand(["yaml", "@scope/x"]), "npm install --save-exact --ignore-scripts --no-audit --no-fund yaml @scope/x");
});
