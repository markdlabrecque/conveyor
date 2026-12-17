// Fleet, health facts about servers gathered over SSH: issues labelled foundry:ready on markdlabrecque/Fleet become pull
// requests. Only the owner approves a plan. Foundry never merges.
import { project } from "@foundry/kernel";

export default project("fleet", {
  repo: "./.foundry/mirrors/fleet.git",
  tracker: { kind: "github", repository: "markdlabrecque/Fleet" },
  branch: "main",
  environment: "fleet",
  approvers: ["markdlabrecque"],
  approval: "thumbs-up",
  dependencies: "fetch-only",
  // A merged change closes its issue.
  tracking: { closeOnMerge: true },
  // Fleet's AGENTS.md: a change holds under 1,500 lines.
  rules: { maxLines: 1500 },
  // The four gates of Fleet's AGENTS.md, offline. The test gate runs every test whatever fails, so its report names each.
  gates: [
    { name: "format", run: "cargo fmt --all --check" },
    { name: "lint", run: "cargo clippy --workspace --all-targets --locked --offline -- -D warnings" },
    {
      name: "test", run: "cargo nextest run --workspace --locked --offline --config-file /opt/foundry/nextest.toml",
      report: { format: "junit", path: "target/nextest/default/junit.xml" },
    },
    { name: "doctest", run: "cargo test --workspace --doc --locked --offline" },
  ],
  workflow: "ticket-to-merge-request",
});
