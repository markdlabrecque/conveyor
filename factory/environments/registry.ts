import { environment } from "@conveyor/kernel";

// Affinity Client Registry's CI runs on node:22 with jq and a git identity (.gitlab-ci.yml, job verify). Setup runs
// `npm ci`, the only time a run reaches the network; the gates then run offline. Its tests make their own throwaway
// git repositories and mock the storage transport, so they need no token and no service.
export default environment("registry", {
  dockerfile: "registry.Dockerfile",
  packages: ["node_modules at the repository root and in packages/* (npm ci has run)"],
  setup: ["npm ci --no-audit --no-fund"],
  egress: ["npm"],
  limits: { cpus: 4, memoryMb: 6144, pids: 2048 },
});
