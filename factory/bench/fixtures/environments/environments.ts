// Environments that only bench cases use: the projects they were made for are defined on their owner's machine, not in
// Conveyor's repository. The bench adds these to the definitions it runs (packages/bench/src/factory.ts); each Dockerfile
// is beside this file.
import { environment } from "@conveyor/kernel";

// Conveyor's own code on Node 24 with git and a git name (see conveyor.Dockerfile). Setup runs `npm ci`, the only time a
// run reaches the network; the gates then run offline.
export const conveyor = environment("conveyor", {
  dockerfile: "conveyor.Dockerfile",
  packages: ["node_modules at the repository root and in packages/* (npm ci has run)"],
  setup: ["npm ci --prefer-offline --no-audit --no-fund"],
  egress: ["npm"],
  limits: { cpus: 4, memoryMb: 6144, pids: 2048 },
});

// Fleet's tests start real SSH, Apache, PHP-FPM, MariaDB, WordPress and Drupal servers as ordinary processes of the
// run's own user, so the image holds them and there are no services. Setup fetches Cargo.lock's crates (the only time a
// run reaches the network); the gates then run offline.
export const fleet = environment("fleet", {
  dockerfile: "fleet.Dockerfile",
  packages: ["/home/conveyor/.cargo/registry/src/*/<crate>-<version>, the source of every Rust crate in Cargo.lock"],
  setup: ["cargo fetch --locked"],
  egress: ["crates"],
  limits: { cpus: 4, memoryMb: 8192, pids: 2048 },
});

// Affinity Client Registry's CI runs on node:22 with jq and a git identity (.gitlab-ci.yml, job verify). Setup runs
// `npm ci`, the only time a run reaches the network; the gates then run offline. Its tests make their own throwaway
// git repositories and mock the storage transport, so they need no token and no service.
export const registry = environment("registry", {
  dockerfile: "registry.Dockerfile",
  packages: ["node_modules at the repository root and in packages/* (npm ci has run)"],
  setup: ["npm ci --no-audit --no-fund"],
  egress: ["npm"],
  limits: { cpus: 4, memoryMb: 6144, pids: 2048 },
});

// Seymour's own scripts/check also runs `npm ci`, `npm audit` and the advisories of `cargo deny`, which need a network
// the gates do not have. Setup fetches both lockfiles' packages (the only time a run reaches the network); the gates
// then run offline. `npm audit` and the advisories stay with the project's CI. The tests run in cargo
// nextest, which the image holds: it writes the JUnit report the test gate is judged by, and runs each test in a process
// of its own, so one that aborts (tests/start.rs without Docker) takes no other test's result with it.
export const seymour = environment("seymour", {
  dockerfile: "seymour.Dockerfile",
  services: [{
    name: "db", image: "postgres:18-alpine", env: { POSTGRES_PASSWORD: "password", POSTGRES_DB: "laravel" },
    ready: "pg_isready -h 127.0.0.1 -U postgres", data: "/var/lib/postgresql", memoryMb: 1024,
  }],
  // A run's CARGO_HOME is in the container's home, not the image's /opt/cargo, which holds only the crates of the tools.
  packages: [
    "node_modules at the repository root (npm ci has run)",
    "/home/conveyor/.cargo/registry/src/*/<crate>-<version>, the source of every Rust crate in Cargo.lock; laravel-rust's documentation is in its docs folder",
  ],
  setup: ["cargo fetch --locked", "npm ci --ignore-scripts --no-audit --no-fund"],
  egress: ["crates", "npm"],
  limits: { cpus: 4, memoryMb: 8192, pids: 2048 },
});
