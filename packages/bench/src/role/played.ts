// The model, played from a start's data: every agent call before the measured one answers with its recorded output and
// writes its recorded files. The measured call goes to the backend under test, after its input is checked against the pin.
// Every step around it is the engine's own, so the inputs a role sees are the ones a real run would give it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { classify, StepError, type AgentBackend, type Json, type Usage, type Workspace } from "@conveyor/kernel";
import { pinOf, type Start } from "./start.ts";

export interface Measured {
  /** The input's pin as the trial saw it. */
  input: string | null;
  /** Set when the input did not hash to the start's pin. */
  drift: { expected: string; actual: string } | null;
  /** What the backend under test answered, when it did. */
  output: Json | null;
  /** The measured call's own turns and time: a call inside a browser step (the judge) has no step row of its own to read them from. */
  turns: number | null;
  durationMs: number | null;
  /** What the measured call threw, with its class: the judge's call is inside a step that swallows most errors, so the journal does not keep them. */
  error: { message: string; errorClass: string; resumeAt?: number } | null;
}

function filesOf(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesOf(join(dir, e.name)) : [join(dir, e.name)]));
}

/**
 * Puts a folder's files into the workspace through its own shell, so that a container's workspace, which is not a folder on
 * this computer, gets them as a local one does. Paths are the start's own data, never a model's.
 */
export async function writeInto(workspace: Workspace, signal: AbortSignal, folder: string): Promise<void> {
  for (const path of filesOf(folder).sort()) {
    const rel = relative(folder, path);
    if (/['\\\n]/.test(rel)) throw new StepError(`a played file's path is not plain: ${rel}`, "refused");
    const body = readFileSync(path).toString("base64");
    const { exitCode, output } = await workspace.run(`mkdir -p '${dirname(rel)}' && printf %s '${body}' | base64 -d > '${rel}'`, signal);
    if (exitCode !== 0) throw new StepError(`the played file ${rel} could not be written: ${output.trim()}`, "engine");
  }
}

const NONE: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };

/**
 * A call number counts the calls of an agent that finished, so that a call tried again after a passing error, or
 * one that goes on from its files, is still the same call.
 */
export function playedStart(start: Start, measure: AgentBackend, record: Measured, options: { pinning?: boolean } = {}): AgentBackend {
  const finished = new Map<string, number>();
  return {
    async run(request) {
      const name = request.agent.name;
      const visit = (finished.get(name) ?? 0) + 1;
      const done = async <T>(result: T): Promise<T> => {
        finished.set(name, visit);
        return result;
      };
      if (name === start.measured.agent && visit === start.measured.visit) {
        const actual = pinOf(request.input);
        record.input = actual;
        // A drifted input is refused before the model is called: nothing is spent on a trial that cannot be scored.
        if (options.pinning) throw new StepError("pinning: the measured call was reached", "refused");
        if (start.input !== undefined && start.input !== actual) {
          record.drift = { expected: start.input, actual };
          throw new StepError("the measured call's input does not hash to the start's pin", "refused");
        }
        if (start.input === undefined) throw new StepError("the start has no pin; run convey bench pin", "refused");
        const began = Date.now();
        const result = await measure.run(request).catch((error) => {
          // A call that ran out of turns or time has worked as long as one that answered: the time and turns it used are its result too.
          record.durationMs = Date.now() - began;
          record.turns = ((error as { usage?: { turns?: number } }).usage?.turns) ?? 0;
          record.error = { message: (error as Error).message, ...classify(error) };
          throw error;
        });
        record.output = result.output;
        record.turns = result.usage?.turns ?? 0;
        record.durationMs = Date.now() - began;
        return done(result);
      }
      const call = start.played.find((p) => p.agent === name && p.visit === visit);
      if (!call) throw new StepError(`the start plays no call ${visit} of ${name}`, "refused");
      const files = join(start.dir, "files", `${name}-${visit}`);
      if (existsSync(files)) await writeInto(request.workspace, request.signal, files);
      return done({ output: call.output, usage: NONE });
    },
  };
}
