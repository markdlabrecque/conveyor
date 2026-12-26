// Fleet, health facts about servers gathered over SSH: issues labelled conveyor:ready on affinitybridge/fleet (git.affinitybridge.com,
// a self-hosted GitLab) become merge requests. Only the owner approves a plan. Conveyor never merges.
// Fleet moved from GitHub with code only: its GitLab issues start again at 1, so the FLG prefix keeps new ticket ids clear
// of the FLT-2 to FLT-124 that earlier runs hold.
import { project } from "@conveyor/kernel";

export default project("fleet", {
  ticketPrefix: "FLG",
  repo: "./.conveyor/mirrors/fleet-gitlab.git",
  tracker: { kind: "gitlab", repository: "affinitybridge/fleet" },
  branch: "main",
  environment: "fleet",
  approvers: ["mark"],
  pageApprovers: { "markdlabrecque@github": "mark" },
  approval: "thumbs-up",
  dependencies: "fetch-only",
  // Fleet's titles are "fix: keep showing refresh results". The type comes from the issue's label. Most of Fleet's issues
  // carry none and add something, so one without a label is a feat, unless the issue says how to title the pull request.
  // A merged change closes its issue.
  tracking: {
    title: { pattern: "{type}: {subject}", types: { bug: "fix", enhancement: "feat", documentation: "docs" }, fallback: "feat" },
    closeOnMerge: true,
  },
  // Fleet's AGENTS.md: a change holds under 1,500 lines.
  rules: { maxLines: 1500 },
  // The four gates of Fleet's AGENTS.md, offline. The test gate runs every test whatever fails, so its report names each.
  gates: [
    { name: "format", run: "cargo fmt --all --check" },
    { name: "lint", run: "cargo clippy --workspace --all-targets --locked --offline -- -D warnings" },
    {
      name: "test", run: "cargo nextest run --workspace --locked --offline --config-file /opt/conveyor/nextest.toml",
      report: { format: "junit", path: "target/nextest/default/junit.xml" },
    },
    { name: "doctest", run: "cargo test --workspace --doc --locked --offline" },
  ],
  workflow: "ticket-to-merge-request",
  // A ticket labelled conveyor:careful always waits for a person to approve its plan.
  labels: { "conveyor:careful": "careful-development" },
});
