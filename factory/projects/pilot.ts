// The pilot: issues labelled conveyor:ready on a private GitHub repository become
// pull requests. `convey serve` polls it with CONVEYOR_GITHUB_TOKEN, a token for
// this repository alone, and keeps the copy in .conveyor that runs start from.
import { project } from "@conveyor/kernel";

export default project("pilot", {
  repo: "./.conveyor/mirrors/pilot.git",
  tracker: { kind: "github", repository: "markdlabrecque/foundry-pilot" },
  environment: "node-24",
  gates: [
    { name: "test", run: "node --test" },
    { name: "style", run: "node scripts/check-style.mjs" },
  ],
  workflow: "ticket-to-merge-request",
  // A ticket labelled conveyor:careful always waits for a person to approve its plan.
  labels: { "conveyor:careful": "careful-development" },
  // The GitLab token was not given this repository, so it is not polled.
  paused: true,
});
