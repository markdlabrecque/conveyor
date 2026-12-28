// Walks a workflow feeding each step its recorded output. Nothing is executed:
// it reads the journal and the definitions, and reports the first difference.
import { byEitherName } from "./names.ts";
import { canonical, hashOf } from "./canonical.ts";
import { history, workflowOf, type Engine } from "./engine.ts";
import { stepInput } from "./input.ts";
import type { InFlight } from "./links.ts";
import { route } from "./router.ts";
import type { Definitions, Json, StepRecord } from "./types.ts";

export interface Difference {
  execution: number;
  step: string | null;
  reason: string;
  /** The parts of the step's input that changed. */
  changed: string[];
}

export interface Replay {
  runId: string;
  executions: number;
  difference: Difference | null;
  /**
   * Set when a run differs from its own recorded definitions and ticket. Nothing but Conveyor's code can then have
   * changed, so only the version that recorded the run can replay it. `commit` is the one its definitions came from.
   */
  recordedByAnother?: { commit: string | null };
}

/**
 * Parts of a step's input that Conveyor began to give after runs had been recorded without them. A recording without
 * one is compared without it. `allowedProtected` repeats what a gate's and a delivery's `rules` hold, compared there.
 * `inFlight` is not one: it is read from the journal and taken as recorded, so a run without it is given none again.
 */
const ADDED_INPUTS = ["allowedProtected"];

export async function replay(engine: Engine, runId: string, definitions?: Definitions): Promise<Replay> {
  const manifest = await engine.manifest(runId);
  const events = await engine.store.events(runId);
  const bundle = await engine.bundle(runId);
  const records = history(events);
  const flow = definitions ? workflowOf(definitions, manifest.project, manifest.workflow) : bundle.workflow;
  const project = definitions ? byEitherName(definitions.projects, manifest.project) : bundle.project;
  const done = (difference: Difference | null): Replay => ({
    runId, executions: records.length, difference,
    ...(difference && !definitions && { recordedByAnother: { commit: manifest.definitions.commit } }),
  });
  const differs = (execution: number, step: string | null, reason: string, changed: string[] = []) =>
    done({ execution, step, reason, changed });
  if (!flow) return differs(1, null, `workflow "${manifest.workflow}" no longer exists`);
  if (!project) return differs(1, null, `project "${manifest.project}" no longer exists`);

  /** Compares what the step would be given now with what it was given then. */
  const compare = (past: StepRecord[], step: string, visit: number): Difference | null => {
    const execution = past.length + 1;
    const started = events.findLast((e) => e.type === "step.started" && e.step === step && e.payload.visit === visit);
    if (!started) return null;
    let input: { [k: string]: Json };
    try {
      // What was read from the workspace is taken as recorded: the diff, and the size of a revised change request.
      // And the other tickets on their way, read from the journal then.
      const { inputs, changeSize, inFlight } = started.payload.input as { inputs?: { diff?: string }; changeSize?: Json; inFlight?: InFlight[] };
      input = stepInput(flow, project, manifest.ticket, past, step, inputs?.diff, changeSize, inFlight);
    } catch (error) {
      return { execution, step, reason: (error as Error).message, changed: [] };
    }
    const recorded = started.payload.input as { [k: string]: Json };
    for (const key of ADDED_INPUTS) if (!(key in recorded)) delete input[key];
    if (hashOf(input) === started.payload.inputHash) return null;
    const changed = [...new Set([...Object.keys(input), ...Object.keys(recorded)])]
      .filter((key) => canonical(input[key]) !== canonical(recorded[key]));
    return { execution, step, reason: `step "${step}" would be given a different input`, changed };
  };

  for (let i = 0; i <= records.length; i++) {
    const past = records.slice(0, i);
    const record = records[i];
    // The records before this one have already matched, so routing them cannot diverge.
    let decision;
    try {
      decision = route(flow, past);
    } catch (error) {
      return differs(i, records[i - 1]!.step, (error as Error).message);
    }
    if (record) {
      if (decision.type !== "run") return differs(i + 1, record.step, `the workflow now ends before step "${record.step}"`);
      if (decision.step !== record.step) return differs(i + 1, record.step, `the workflow now runs "${decision.step}" where "${record.step}" ran`);
    }
    const next = record?.step ?? (decision.type === "run" ? decision.step : null);
    if (next && flow.steps[next]) {
      const difference = compare(past, next, past.filter((r) => r.step === next).length + 1);
      if (difference) return done(difference);
    }
    if (!record) {
      // After a retry the earlier end is history; the run counts as ended only by its latest finish.
      const ended = events.findLast((e) => e.type === "run.finished" || e.type === "run.retried");
      const finished = ended?.type === "run.finished" && ended.payload.routed ? ended : undefined;
      if (!finished) break;
      if (decision.type === "run") return differs(i + 1, decision.step, `the workflow now goes on to "${decision.step}" after the recorded end`);
      if (decision.state !== finished.payload.state) {
        return differs(i + 1, null, `the run would now end as ${decision.state}, not ${finished.payload.state}`);
      }
    }
  }
  return done(null);
}
