// The pi-dispatcher plugin for Pi Roam: issues labelled conveyor:ready on markdlabrecque/pi-dispatcher become pull requests into main.
// Only the owner approves a plan. Conveyor does not merge.
import { project } from "@conveyor/kernel";

export default project("pi-dispatcher", {
  ticketPrefix: "PDS",
  repo: "./.conveyor/mirrors/pi-dispatcher.git",
  tracker: { kind: "github", repository: "markdlabrecque/pi-dispatcher" },
  branch: "main",
  environment: "pi-plugin",
  approvers: ["markdlabrecque"],
  pageApprovers: { "markdlabrecque@github": "markdlabrecque" },
  approval: "thumbs-up",
  dependencies: "fetch-only",
  tracking: { closeOnMerge: true },
  gates: [
    { name: "check", run: "npm run check" },
    { name: "test", run: "npm test" },
    { name: "page-test", run: "npm run test:page" },
  ],
  workflow: "ticket-to-merge-request",
});
