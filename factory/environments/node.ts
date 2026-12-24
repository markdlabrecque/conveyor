import { environment } from "@conveyor/kernel";

// The sample has no dependencies. A project that has them installs them in
// `setup`, the only time a run reaches the network, such as:
//   setup: ["npm ci"], egress: ["npm"]
export default environment("node-24", { image: "node:24-slim", limits: { cpus: 2, memoryMb: 2048, pids: 512 } });
