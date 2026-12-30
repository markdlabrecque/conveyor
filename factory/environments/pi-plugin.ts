import { environment } from "@conveyor/kernel";

// A Pi Roam plugin repository (see pi-plugin.Dockerfile). Setup runs `npm ci`; the gates then run offline.
export default environment("pi-plugin", {
  dockerfile: "pi-plugin.Dockerfile",
  packages: ["node_modules at the repository root (npm ci has run); Pi Roam's source and docs are in node_modules/@earendil-works/pi-roam"],
  setup: ["npm ci --no-audit --no-fund"],
  egress: ["npm"],
  limits: { cpus: 4, memoryMb: 6144, pids: 2048 },
});
