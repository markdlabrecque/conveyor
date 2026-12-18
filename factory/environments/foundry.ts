import { environment } from "@foundry/kernel";

// Foundry's own code on Node 24 with git and a git name (see foundry.Dockerfile). Setup runs `npm ci`, the only time a
// run reaches the network; the gates then run offline.
export default environment("foundry", {
  dockerfile: "foundry.Dockerfile",
  packages: ["node_modules at the repository root and in packages/* (npm ci has run)"],
  setup: ["npm ci --prefer-offline --no-audit --no-fund"],
  egress: ["npm"],
  limits: { cpus: 4, memoryMb: 6144, pids: 2048 },
});
