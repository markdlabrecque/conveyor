import { project } from "@conveyor/kernel";

export default project("handbook", {
  repo: "../handbook",
  environment: "node-24",
  gates: [{ name: "links", run: "sh check-links.sh" }],
  workflow: "docs-change",
});
