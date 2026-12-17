// The pilot: issues labelled foundry:ready on a private GitHub repository become
// pull requests. `foundry serve` polls it with FOUNDRY_GITHUB_TOKEN, a token for
// this repository alone, and keeps the copy in .foundry that runs start from.
import { project } from "@foundry/kernel";

export default project("pilot", {
  repo: "./.foundry/mirrors/pilot.git",
  tracker: { kind: "github", repository: "markdlabrecque/foundry-pilot" },
  environment: "node-24",
  gates: [
    { name: "test", run: "node --test" },
    { name: "style", run: "node scripts/check-style.mjs" },
  ],
  workflow: "ticket-to-merge-request",
  // The GitLab token was not given this repository, so it is not polled.
  paused: true,
});
