// Foundry itself: issues labelled foundry:ready on markdlabrecque/foundry become pull requests into develop. Only the
// owner approves a plan. Merge is opted in: Foundry squash-merges its own pull request into develop once the run's gates
// passed and GitHub says it has no conflicts, and never into main, because release to main stays the captain's decision.
import { project } from "@foundry/kernel";

export default project("foundry", {
  repo: "./.foundry/mirrors/foundry.git",
  tracker: { kind: "github", repository: "markdlabrecque/foundry" },
  branch: "develop",
  environment: "node-24",
  approvers: ["markdlabrecque"],
  pageApprovers: { "markdlabrecque@github": "markdlabrecque" },
  approval: "thumbs-up",
  merge: { enabled: true, method: "squash" },
  gates: [
    { name: "typecheck", run: "npm run typecheck" },
    {
      name: "test",
      run: "mkdir -p node_modules/.foundry && npm test -- --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=node_modules/.foundry/junit.xml",
      report: { format: "junit", path: "node_modules/.foundry/junit.xml" },
    },
  ],
  workflow: "ticket-to-merge-request",
});
