import { project } from "@conveyor/kernel";

export default project("greeter", {
  repo: "../greeter",
  environment: "node-24",
  // Unset so that the target's tests also fail inside `node --test`, where Conveyor's own tests run them.
  gates: [{ name: "test", run: "env -u NODE_TEST_CONTEXT node --test" }],
  workflow: "fix-and-test",
  labels: { documentation: "docs-change" },
});
