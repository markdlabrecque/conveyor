// Seymour, a CMS on Laravel for Rust: issues labelled foundry:ready on markdlabrecque/seymour become pull requests.
// Only the owner approves a plan. Foundry never merges.
import { project } from "@foundry/kernel";

const db = "DATABASE_URL=postgres://postgres:password@db:5432/laravel";

export default project("seymour", {
  repo: "./.foundry/mirrors/seymour.git",
  tracker: { kind: "github", repository: "markdlabrecque/seymour" },
  // Its work merges into develop (its last 14 merged pull requests did), and main lacks 14 of develop's commits.
  branch: "develop",
  environment: "seymour",
  approvers: ["markdlabrecque"],
  approval: "thumbs-up",
  dependencies: "fetch-only",
  // A merged change closes its issue.
  tracking: { closeOnMerge: true },
  // scripts/check on develop, minus its network steps: npm ci and cargo fetch run in setup; npm audit and the advisories
  // part of cargo deny stay in CI. cargo deny's bans, licenses and sources need no network.
  gates: [
    { name: "format", run: "cargo fmt --all --check" },
    { name: "lint", run: "cargo clippy --all-targets --locked --offline -- -D warnings" },
    { name: "docs", run: 'RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --locked --offline' },
    { name: "frontend", run: "npm run --silent check && npm run --silent types:check && npm run --silent build && node scripts/public-bundle-check.mjs" },
    { name: "fixture", run: "node scripts/rich-text-fixture.mjs --check" },
    { name: "shear", run: "cargo shear --deny-warnings --locked" },
    { name: "deny", run: "cargo deny --locked --offline check bans licenses sources" },
    { name: "test", run: `${db} cargo test --locked --offline` },
  ],
  workflow: "ticket-to-merge-request",
});
