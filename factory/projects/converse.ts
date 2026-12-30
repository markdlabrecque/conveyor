// Converse, a hands-free voice client and relay server: issues labelled conveyor:ready on markdlabrecque/converse become
// pull requests into main. Only the owner approves a plan. Conveyor does not merge.
import { project } from "@conveyor/kernel";

export default project("converse", {
  ticketPrefix: "CVS",
  repo: "./.conveyor/mirrors/converse.git",
  tracker: { kind: "github", repository: "markdlabrecque/converse" },
  branch: "main",
  environment: "converse",
  approvers: ["markdlabrecque"],
  pageApprovers: { "markdlabrecque@github": "markdlabrecque" },
  approval: "thumbs-up",
  dependencies: "fetch-only",
  tracking: { closeOnMerge: true },
  // The Linux jobs of .github/workflows, offline. The protocol script does not exist until the protocol ticket adds it.
  gates: [
    { name: "server-build", run: "swift build --package-path server --build-tests --disable-automatic-resolution" },
    { name: "server-test", run: "swift test --package-path server --disable-automatic-resolution" },
    { name: "portable-core", run: "bash ios/Converse/scripts/test-portable-core.sh" },
    { name: "protocol", run: "npm run --if-present --silent check:protocol" },
  ],
  workflow: "ticket-to-merge-request",
});
