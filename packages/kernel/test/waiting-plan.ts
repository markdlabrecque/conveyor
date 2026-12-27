// A run of the greeter project waiting at `approve`, with a played plan that lists the given files, in the sandbox's
// own journal, so that the CLI and the MCP server answer it as they would any other. The workflow ends after
// `approve`, so going on calls no model.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, loadDefinitions, SqliteJournal, type AgentBackend, type Ticket } from "@conveyor/kernel";
import { commitAll, write, type Sandbox } from "./support.ts";

const FLOW = `import { agent, human, workflow } from "@conveyor/kernel";
import { planner } from "../agents/agents.ts";

const Plan = { type: "object", required: ["summary", "files"], properties: { summary: { type: "string" }, files: { type: "array", items: { type: "string" } } } };

export default workflow("plan-only", {
  title: "Plan only",
  steps: { plan: agent(planner, { out: Plan }), approve: human("Approve {{plan.summary}}?", { timeout: "7d" }) },
  flow: ["plan", "approve"],
});
`;

/** Commits the workflow, and the greeter project with `protectedOk: "typed"` when asked; returns the waiting run's id. */
export async function waitingPlan(box: Sandbox, files: string[], typed = false): Promise<string> {
  write(box.factory, { "factory/workflows/plan-only.ts": FLOW });
  if (typed) {
    const path = join(box.factory, "factory/projects/greeter.ts");
    write(box.factory, { "factory/projects/greeter.ts": readFileSync(path, "utf8").replace(`workflow: "fix-and-test",`, `workflow: "fix-and-test",\n  protectedOk: "typed",`) });
  }
  commitAll(box.factory, "feat: a workflow that ends at its plan's approval");
  const agent: AgentBackend = {
    run: async () => ({ output: { summary: "Trim the title", files }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, turns: 1 }, transcript: "" }),
  };
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const engine = new Engine({ store, dataDir: box.data, backends: { agent } });
  const runId = await engine.createRun({
    loaded: await loadDefinitions(box.factory), root: box.factory, project: "greeter", workflow: "plan-only",
    ticket: { id: "GA-1", title: "Trim spaces from slugs", body: "", comments: [], labels: [], priority: 3 } as Ticket,
  });
  const state = await engine.drive(runId);
  if (state !== "waiting") throw new Error(`the run is ${state}, not waiting`);
  await store.close();
  return runId;
}

/** The comment of the run's newest gate answer, read from the sandbox's journal. */
export async function answeredComment(box: Sandbox, runId: string): Promise<unknown> {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  const answered = (await store.events(runId)).findLast((e) => e.type === "gate.answered");
  await store.close();
  return answered?.payload.comment;
}
