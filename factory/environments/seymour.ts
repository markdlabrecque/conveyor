import { environment } from "@foundry/kernel";

// Seymour's own scripts/check also runs `npm ci`, `npm audit` and `cargo deny`, which need a network the gates
// do not have. Setup fetches both lockfiles' packages (the only time a run reaches the network); the gates then
// run offline. `npm audit` and `cargo deny` stay with the project's CI.
export default environment("seymour", {
  dockerfile: "seymour.Dockerfile",
  services: [{
    name: "db", image: "postgres:18-alpine", env: { POSTGRES_PASSWORD: "password", POSTGRES_DB: "laravel" },
    ready: "pg_isready -h 127.0.0.1 -U postgres", data: "/var/lib/postgresql", memoryMb: 1024,
  }],
  setup: ["cargo fetch --locked", "npm ci --ignore-scripts --no-audit --no-fund"],
  egress: ["crates", "npm"],
  limits: { cpus: 4, memoryMb: 8192, pids: 2048 },
});
