// Eight read-only tools that answer questions about Conveyor's operations. Each
// answer is text of at most MAX_ANSWER characters with likely secrets replaced.
import { GROUPS } from "@conveyor/kernel";
import { brief, page } from "./page.ts";
import { guide, measures, settings } from "./reference.ts";
import { findRuns, now, runStory, searchLog, stepDetail } from "./runs.ts";
import type { Source } from "./source.ts";

export { MAX_ANSWER } from "./page.ts";
export type { Chat, Source } from "./source.ts";

type Schema = { [key: string]: unknown };

export interface AskTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Schema; required: string[]; additionalProperties: false };
  answer(args: { [key: string]: unknown }): Promise<string>;
}

const string = (description: string, more: Schema = {}) => ({ type: "string", description, ...more });
const integer = (description: string, minimum: number, maximum?: number) => ({ type: "integer", description, minimum, ...(maximum !== undefined && { maximum }) });
const RUN = string("A run id, or a ticket id such as CNV-85 for its newest run.");
const PROJECT = string("Only this project.");

export function askTools(source: Source): AskTool[] {
  const tool = <Args>(name: string, description: string, properties: Schema, required: string[], text: (args: Args) => Promise<string>): AskTool => ({
    name,
    description: `${description} At most 8,000 characters; a longer answer says how to read on with offset.`,
    inputSchema: {
      type: "object", required, additionalProperties: false,
      properties: { ...properties, offset: integer("Where to read on, as a cut answer says. Default 0.", 0) },
    },
    answer: async ({ offset, ...args }) => {
      try {
        return page(name, await text(args as Args), offset as number | undefined);
      } catch (error) {
        throw new Error(brief((error as Error).message, 1000));
      }
    },
  });
  return [
    tool("now", "What Conveyor is doing: health, queue, runs not finished, open gates and spending.", {}, [], () => now(source)),
    tool<Parameters<typeof findRuns>[1]>("find_runs", "Runs, newest first, with state, time, cost and reason.", {
      project: PROJECT,
      state: string("Only this state.", { enum: ["queued", "running", "waiting", "parked", "delivered", "needs_person", "failed", "cancelled"] }),
      ticket: string("Only this ticket's runs, such as CNV-85."),
      since: string("A date, or a span such as 24h or 7d."),
    }, [], (args) => findRuns(source, args)),
    tool<Parameters<typeof runStory>[1]>("run_story",
      "One run in order: steps, outcomes, reasons, times, cost, gates, retries and what became of its change request.",
      { run: RUN, project: PROJECT }, ["run"], (args) => runStory(source, args)),
    tool<Parameters<typeof stepDetail>[1]>("step_detail", "One step of a run: its whole result, error and failing tests. Step plan gives the newest plan.", {
      run: RUN, step: string("A step id as run_story names it."), visit: integer("Default: the last.", 1), project: PROJECT,
    }, ["run", "step"], (args) => stepDetail(source, args)),
    tool<Parameters<typeof searchLog>[1]>("search_log", "Lines of a run's logs and agent transcripts that contain a text, with their neighbours.", {
      run: RUN, text: string("Plain text, not a pattern; case is ignored.", { minLength: 1 }), step: string("Only this step's files."),
      context: integer("Lines shown around each match. Default 2.", 0, 10), matches: integer("Most matches shown. Default 20.", 1, 100), project: PROJECT,
    }, ["run", "text"], (args) => searchLog(source, args)),
    tool<Parameters<typeof measures>[1]>("measures", "The measures of convey stats, and two definitions commits side by side.", {
      by: { type: "array", items: { type: "string", enum: [...GROUPS] }, minItems: 1, description: "Default: workflow." },
      since: string("A date, or a span such as 24h or 7d."), project: PROJECT, workflow: string("Only this workflow."), run: string("Only this run id."),
      compare: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2, description: "Two definitions commits, by any unique prefix." },
    }, [], (args) => measures(source, args)),
    tool<Parameters<typeof guide>[0]>("guide", "Conveyor's README by section: how it works and which commands to run.",
      { section: string("A section's heading, or part of it. Without it, the sections are listed.") }, [], (args) => guide(args)),
    tool<Parameters<typeof settings>[1]>("settings", "The committed projects, gates, limits, agents and workflows.",
      { project: string("Only this project, with its gate commands.") }, [], (args) => settings(source, args)),
  ];
}
