// The model under test, played from a start's own examples: its right answer and a wrong one that a person could take
// for a plausible one. Everything the harness does around it is real: the engine, git, the gates, the local forge, the
// fresh-workspace checks. A stand-in proves the harness and the checks, never what a real model would answer.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentBackend, Json } from "@foundry/kernel";
import { writeInto } from "../src/role/played.ts";
import type { Start } from "../src/role/start.ts";

export type Way = "right" | "wrong";

export interface Counted { backend: AgentBackend; calls: string[] }

export function exampleBackend(start: Start, way: Way): Counted {
  const calls: string[] = [];
  const folder = join(start.dir, "examples", way);
  const backend: AgentBackend = {
    async run({ agent, workspace, signal }) {
      calls.push(agent.name);
      if (existsSync(join(folder, "files"))) await writeInto(workspace, signal, join(folder, "files"));
      const output = JSON.parse(readFileSync(join(folder, "output.json"), "utf8")) as Json;
      return { output, usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.01, turns: 1 } };
    },
  };
  return { backend, calls };
}
