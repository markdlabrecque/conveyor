import { project } from "@foundry/kernel";

export default project("greeter", {
  repo: "../greeter",
  environment: "node-24",
  gates: [{ name: "test", run: "node --test" }],
  workflow: "fix-and-test",
  labels: { documentation: "docs-change" },
});
