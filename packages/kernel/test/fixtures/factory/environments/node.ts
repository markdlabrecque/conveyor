import { environment } from "@conveyor/kernel";

export default environment("node-24", { image: "node:24-slim", limits: { cpus: 2, memoryMb: 2048, pids: 512 } });
