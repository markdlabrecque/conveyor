// Seymour, a CMS on Laravel for Rust: issues labelled foundry:ready on markdlabrecque/seymour become pull requests.
// Only the owner approves a plan. Foundry never merges.
import { project } from "@foundry/kernel";

const db = "DATABASE_URL=postgres://postgres:password@db:5432/laravel";

export default project("seymour", {
  repo: "./.foundry/mirrors/seymour.git",
  tracker: { kind: "github", repository: "markdlabrecque/seymour" },
  environment: "seymour",
  approvers: ["markdlabrecque"],
  dependencies: "fetch-only",
  // scripts/check, minus its network steps (npm ci and cargo fetch run in setup; npm audit and cargo deny stay in CI).
  gates: [
    { name: "format", run: "cargo fmt --all --check" },
    { name: "lint", run: "cargo clippy --all-targets --locked --offline -- -D warnings" },
    { name: "docs", run: 'RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --locked --offline' },
    { name: "frontend", run: "npm run --silent check && npm run --silent types:check && npm run --silent build && node scripts/public-bundle-check.mjs" },
    { name: "test", run: `${db} cargo test --locked --offline` },
  ],
  workflow: "ticket-to-merge-request",
});
