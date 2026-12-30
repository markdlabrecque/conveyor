// The pi-voice-mode plugin for Pi Roam: issues labelled conveyor:ready on markdlabrecque/pi-voice-mode become pull requests into main.
// Only the owner approves a plan. Conveyor does not merge.
import { project } from "@conveyor/kernel";

export default project("pi-voice-mode", {
  ticketPrefix: "PVM",
  repo: "./.conveyor/mirrors/pi-voice-mode.git",
  tracker: { kind: "github", repository: "markdlabrecque/pi-voice-mode" },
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
  ],
  workflow: "ticket-to-merge-request",
});
