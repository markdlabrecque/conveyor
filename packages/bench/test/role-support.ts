// The model under test, played from a start's own examples: its right answer and a wrong one that a person could take
// for a plausible one. Everything the harness does around it is real: the engine, git, the gates, the local forge, the
// fresh-workspace checks. A stand-in proves the harness and the checks, never what a real model would answer.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentBackend, Json, Workspace } from "@conveyor/kernel";
import { writeInto } from "../src/role/played.ts";
import { WRITING_ROLES, type Start } from "../src/role/start.ts";
import { SOLUTIONS } from "./case-solutions.ts";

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

/** A change that touches nothing a hidden check reads, written through the workspace's shell so that a container's workspace gets it too. */
async function note(workspace: Workspace, signal: AbortSignal): Promise<void> {
  const { exitCode, output } = await workspace.run("printf 'Notes on the change.\\n' > CHANGES.md", signal);
  if (exitCode !== 0) throw new Error(`the note could not be written: ${output.trim()}`);
}

/**
 * The model for a whole run of a role case, played from the case's start for the role: each call the start plays is
 * answered as it plays it, the measured agent from the start's right or wrong example (at every visit, as a mend or a fix
 * can run again), the reviewer clean, and the implementer, when the start plays none, with the case's right files or, the
 * wrong way, a note that changes nothing the hidden check looks at. A role whose start plays the implementer keeps that
 * play for the right way; for a reading role the wrong way drops it, so the change that was asked for is not made.
 */
export function wholeRunBackend(start: Start, way: Way): Counted {
  const calls: string[] = [];
  const visits = new Map<string, number>();
  const usage = { inputTokens: 1000, outputTokens: 100, costUsd: 0.01, turns: 1 };
  const backend: AgentBackend = {
    async run({ agent, workspace, signal }) {
      calls.push(agent.name);
      const visit = (visits.get(agent.name) ?? 0) + 1;
      visits.set(agent.name, visit);
      if (agent.name === start.measured.agent && visit >= start.measured.visit) {
        const folder = join(start.dir, "examples", way);
        if (existsSync(join(folder, "files"))) await writeInto(workspace, signal, join(folder, "files"));
        return { output: JSON.parse(readFileSync(join(folder, "output.json"), "utf8")) as Json, usage };
      }
      const reads = !WRITING_ROLES.includes(start.role);
      const played = start.played.find((p) => p.agent === agent.name && p.visit === visit);
      if (played) {
        const files = join(start.dir, "files", `${agent.name}-${visit}`);
        const kept = !(way === "wrong" && reads && agent.name === "implementer");
        if (kept && existsSync(files)) await writeInto(workspace, signal, files);
        if (!kept) await note(workspace, signal);
        return { output: played.output, usage };
      }
      const clean: { [k: string]: Json } = { blocking: [], notes: [], made_up: [] };
      if (agent.name === "reviewer") return { output: clean, usage };
      if (agent.name === "implementer") {
        const solution = SOLUTIONS[start.case.id];
        if (way === "right" && solution && !("from" in solution)) {
          for (const [path, text] of Object.entries(solution)) { mkdirSync(dirname(join(workspace.dir, path)), { recursive: true }); writeFileSync(join(workspace.dir, path), text); }
        } else await note(workspace, signal);
        const change: { [k: string]: Json } = { summary: "Made the change.", tests_added: [], notes: [], made_up: [] };
        return { output: change, usage };
      }
      throw new Error(`the start for ${start.id} plays no call ${visit} of ${agent.name}`);
    },
  };
  return { backend, calls };
}
