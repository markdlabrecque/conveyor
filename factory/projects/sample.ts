// The sample project. `npm run example:setup` makes its repository and its
// forge, a bare repository, from examples/sample-app.
import { project } from "@foundry/kernel";

export default project("sample", {
  repo: "./.foundry/example/sample-app",
  branch: "main",
  tracker: { kind: "local", path: "./.foundry/example/forge.git" },
  environment: "node-24",
  // Each gate is charged by name: one that already fails on the base commit is not held against a run.
  gates: [
    { name: "test", run: "node --test" },
    { name: "style", run: "node scripts/check-style.mjs" },
  ],
  // The careful default, and the quick one for tickets labelled foundry:quick.
  workflow: "ticket-to-merge-request",
  workflows: ["ticket-to-merge-request", "quick-merge-request"],
  labels: { "foundry:quick": "quick-merge-request" },
});
