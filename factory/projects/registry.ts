// Affinity Client Registry: issues labelled foundry:ready on affinitybridge/affinity-client-registry (git.affinitybridge.com,
// a self-hosted GitLab) become merge requests into develop.
// Its AGENTS.md makes develop the base of all work, and merging develop into main deploys to production, so Foundry
// never targets main and never merges. Only the owner approves a plan.
import { project } from "@foundry/kernel";

export default project("registry", {
  repo: "./.foundry/mirrors/registry.git",
  tracker: { kind: "gitlab", repository: "affinitybridge/affinity-client-registry" },
  branch: "develop",
  environment: "registry",
  approvers: ["mark"],
  approval: "thumbs-up",
  // Its AGENTS.md: a merge request is titled "docs: #211 subject", the type taken from the issue's label, never chosen by
  // a model. Foundry takes off the stage it set before; a stage a person set, such as stage::ready, stays. The issue
  // stays open after a merge, for the release. The label names in `types` are the registry's type labels; one it lacks falls to chore.
  tracking: {
    title: {
      pattern: "{type}: #{number} {subject}",
      types: { bug: "fix", fix: "fix", feature: "feat", enhancement: "feat", docs: "docs", documentation: "docs", refactor: "refactor", test: "test", chore: "chore" },
      fallback: "chore",
    },
    labels: { start: { add: ["stage::building"] }, review: { add: ["stage::review"] }, merge: { add: ["stage::ready-to-release"] } },
    closeOnMerge: false,
  },
  // The CI's deploy and container files are the captain's to change: a plan that needs one says so in an `allow:` line.
  rules: { protectedPaths: [".gitlab-ci.yml", ".gitlab/**", "deploy/**", "docker/**", "scripts/deploy/**", "**/Dockerfile*", "docker-compose*.yml"] },
  // The verify job of .gitlab-ci.yml, in its order. `npm test` is vitest, then the registry-mcp workspace's tests; vitest
  // writes the JUnit report for the first part.
  gates: [
    { name: "seam", run: "npm run lint:seam" },
    { name: "sdk", run: "npm run sdk:build" },
    { name: "typecheck", run: "npm run typecheck" },
    { name: "openapi", run: "npm run openapi:check" },
    {
      name: "test",
      run: "npx vitest run --reporter=default --reporter=junit --outputFile.junit=node_modules/.foundry/junit.xml && npm run test --workspace @affinitybridge/registry-mcp",
      report: { format: "junit", path: "node_modules/.foundry/junit.xml" },
    },
    { name: "build", run: "npm run build" },
  ],
  workflow: "ticket-to-merge-request",
});
