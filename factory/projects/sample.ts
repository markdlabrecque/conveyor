// The sample project. `npm run example:setup` makes its repository and its
// forge, a bare repository, from examples/sample-app.
import { project } from "@conveyor/kernel";

export default project("sample", {
  repo: "./.conveyor/example/sample-app",
  branch: "main",
  tracker: { kind: "local", path: "./.conveyor/example/forge.git" },
  environment: "node-24",
  // Each gate is charged by name: one that already fails on the base commit is not held against a run.
  gates: [
    { name: "test", run: "node --test" },
    { name: "style", run: "node scripts/check-style.mjs" },
  ],
  // The default, careful-development for tickets labelled conveyor:careful, and the quick one for tickets labelled conveyor:quick.
  workflow: "ticket-to-merge-request",
  workflows: ["ticket-to-merge-request", "careful-development", "quick-merge-request"],
  labels: { "conveyor:careful": "careful-development", "conveyor:quick": "quick-merge-request" },
});
