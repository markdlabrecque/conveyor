import { environment } from "@conveyor/kernel";

// Seymour's own scripts/check also runs `npm ci`, `npm audit` and the advisories of `cargo deny`, which need a network
// the gates do not have. Setup fetches both lockfiles' packages (the only time a run reaches the network); the gates
// then run offline. `npm audit` and the advisories stay with the project's CI. The tests run in cargo
// nextest, which the image holds: it writes the JUnit report the test gate is judged by, and runs each test in a process
// of its own, so one that aborts (tests/start.rs without Docker) takes no other test's result with it.
export default environment("seymour", {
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
