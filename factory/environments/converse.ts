import { environment } from "@conveyor/kernel";

// Converse's Linux checks (see converse.Dockerfile). Setup fetches the server's Swift packages from GitHub and the root
// npm packages; the gates then run offline. Xcode does not exist here: the iOS app and CarPlay code is compiled by the
// repository's own macOS workflows on the pull request.
export default environment("converse", {
  dockerfile: "converse.Dockerfile",
  packages: [
    "node_modules at the repository root (npm ci has run)",
    "server/.build/checkouts, the source of every Swift package in server/Package.resolved",
  ],
  setup: ["swift package resolve --package-path server", "npm ci --ignore-scripts --no-audit --no-fund"],
  egress: ["npm", "github.com", "codeload.github.com", "objects.githubusercontent.com"],
  limits: { cpus: 6, memoryMb: 12288, pids: 4096 },
});
