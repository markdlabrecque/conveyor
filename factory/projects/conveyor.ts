// Conveyor's own code: issues labelled conveyor:ready on markdlabrecque/conveyor become pull requests into develop.
// Only the owner approves a plan. Merge is opted in: Conveyor squash-merges its own pull request into develop once the run's gates
// passed and GitHub says it has no conflicts, and never into main, because release to main stays the captain's decision.
import { project } from "@conveyor/kernel";

export default project("conveyor", {
  repo: "./.conveyor/mirrors/conveyor.git",
  tracker: { kind: "github", repository: "markdlabrecque/conveyor" },
  branch: "develop",
  environment: "conveyor",
  approvers: ["markdlabrecque"],
  pageApprovers: { "markdlabrecque@github": "markdlabrecque" },
  approval: "thumbs-up",
  dependencies: "fetch-only",
  merge: { enabled: true, method: "squash" },
  // A merged change closes its issue.
  tracking: { closeOnMerge: true },
  // The code that installs and upgrades the running service is the owner's to change: a plan that needs one says so in an `allow:` line.
  rules: { protectedPaths: ["packages/cli/src/service.ts", "packages/cli/src/service*.ts"] },
  // The test gate runs the files `npm test` runs and adds a JUnit report. It calls node itself because Node ignores options
  // after the file pattern, which is where `npm test --` puts them. The Docker suites (test:workflow, test:agent,
  // test:sandbox) cannot run inside a run container and are not gates.
  gates: [
    { name: "typecheck", run: "npm run typecheck" },
    {
      name: "test",
      run: 'mkdir -p node_modules/.conveyor && node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=node_modules/.conveyor/junit.xml "packages/*/test/*.test.ts"',
      report: { format: "junit", path: "node_modules/.conveyor/junit.xml" },
    },
  ],
  workflow: "ticket-to-merge-request",
  // A ticket labelled conveyor:careful always waits for a person to approve its plan.
  labels: { "conveyor:careful": "careful-development" },
});
