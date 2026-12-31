// Conveyor's control tools and run resources. No tool edits a definition: a
// definition changes only through a git commit, or an edit of a plain factory folder, which definitions_validate reads.
import { fromJsonSchema, McpServer, ResourceNotFoundError, ResourceTemplate, type ServerContext } from "@modelcontextprotocol/server";
import {
  addLinks, answerWaiting, bothNames, byEitherName, LINKS_RUN, openLinks, removeLinks, UNDER_WAY_NOTE, underWay,
  compare, diagnose, GROUPS, loadDefinitions, parseSince, parseTraceparent, standing, stats, validate, ValidationError, VERSION, workflowOf, workflowsOf, workflowTitle,
  type Definitions, type Group, type RunRow, type Ticket,
} from "@conveyor/kernel";
import { askTools } from "@conveyor/ask";
import type { Conveyor } from "./conveyor.ts";
import { mermaid, type StepNumbers } from "./mermaid.ts";

type Schema = { [key: string]: unknown };

const string = (description: string, more: Schema = {}) => ({ type: "string", description, ...more });
const integer = (description: string, more: Schema = {}) => ({ type: "integer", description, ...more });
const object = (properties: Schema, required: string[] = []) => ({ type: "object" as const, properties, required, additionalProperties: false });

const RUN_ID = string("A run id, as run_start and run_list return it.", { pattern: "^r-[a-z0-9]+-[0-9a-f]+$" });
const COMMIT = string(
  "A commit of the repository holding factory/, or for a plain factory folder a saved version id (folder-…, or a unique start of it). Default: HEAD, or the plain folder as it is now.",
  { pattern: "^[^-]" },
);
const RUN_STATES = ["queued", "running", "waiting", "parked", "delivered", "needs_person", "failed", "cancelled"];
const ARTIFACT = /^[0-9a-f]{64}$/;

const resources = (runId: string) => ({ manifest: `conveyor://runs/${runId}/manifest`, journal: `conveyor://runs/${runId}/journal` });
// The schemes a run's resources are read by, under both product names: the first is the one the links above use.
const SCHEMES = ["conveyor", "foundry"];

/** The trace context a call carries in _meta, when it is a well-formed one. */
function traceparentOf(context: ServerContext): string | undefined {
  const value = context.mcpReq._meta?.traceparent;
  return parseTraceparent(value) ? (value as string) : undefined;
}

export function createServer({ engine, root, scheduler, check, current }: Conveyor): McpServer {
  const server = new McpServer({ name: "conveyor", version: VERSION }, {
    instructions:
      "Conveyor runs tickets through fixed workflows. Start a run with run_start, then poll run_events with the last seq you saw "
      + "until finished is true. A run in state waiting needs gate_answer, and the answer should be a person's. Definitions live in "
      + "factory/ in git and change only by a commit, or in a plain factory folder whose runs save the versions they used as folder-… ids; "
      + "check one with definitions_validate.",
  });

  // Tools are listed in the order they are registered here.
  const tool = <Args>(
    name: string, description: string, input: ReturnType<typeof object>, readOnly: boolean,
    handle: (args: Args, context: ServerContext) => Promise<{ [key: string]: unknown }>,
  ) => {
    server.registerTool(
      name,
      { description, inputSchema: fromJsonSchema<Args>(input as never), annotations: { readOnlyHint: readOnly } },
      async (args, context) => {
        const result = await handle(args as Args, context);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
      },
    );
  };

  async function existing(runId: string): Promise<RunRow> {
    const run = await engine.store.run(runId);
    if (!run) throw new Error(`run "${runId}" does not exist`);
    return run;
  }

  /** A named version, or else the service's current definitions: its folder's last good version when it watches one. */
  const load = (commit?: string) => !commit && current ? current() : loadDefinitions(root, { ...(commit && { commit }), data: engine.dataDir });

  async function definitions(commit?: string): Promise<{ definitions: Definitions; commit: string }> {
    const loaded = await load(commit);
    return { definitions: loaded.definitions, commit: loaded.commit! };
  }

  async function valid(commit?: string) {
    const loaded = await definitions(commit);
    const errors = validate(loaded.definitions);
    if (errors.length) throw new ValidationError(errors);
    return loaded;
  }

  const openGates = async (runId?: string) => {
    const open = [];
    for (const run of await engine.store.runs()) {
      if ((runId !== undefined && run.runId !== runId) || run.finishedAt !== null) continue;
      const gate = standing(await engine.store.events(run.runId)).gate;
      if (gate) open.push({ run_id: gate.runId, step: gate.step, question: gate.question, choices: gate.choices, expiresAt: new Date(gate.expiresAt).toISOString() });
    }
    return open;
  };

  // A run at an open gate is on its way out of the scheduler. Its container may take seconds to go.
  const atRest = async (runId: string) => {
    if ((await openGates(runId)).length) await scheduler.settled(runId);
  };

  const position = async (run: RunRow) => {
    const current = run.finishedAt === null ? standing(await engine.store.events(run.runId)).current : null;
    return current ? { step: current.step, status: current.status, visit: current.visit, attempt: current.attempt } : null;
  };

  tool<{ project: string; ticket: Partial<Ticket> & { id: string; title: string }; commit?: string }>(
    "run_start",
    "Start a run of a ticket in a project. Returns its run id at once; the run goes on in this server.",
    object({
      project: string("A project id from project_list."),
      ticket: object({
        id: string("The ticket's id.", { minLength: 1 }),
        title: string("The ticket's title."),
        body: string("The ticket's text."),
        comments: { type: "array", items: { type: "string" } },
        labels: { type: "array", items: { type: "string" }, description: "Labels may pick the project's workflow." },
        priority: integer("1 is the most urgent. Default 3."),
      }, ["id", "title"]),
      commit: COMMIT,
    }, ["project", "ticket"]),
    false,
    async (args, context) => {
      const loaded = await load(args.commit);
      const traceparent = traceparentOf(context);
      const runId = await engine.createRun({ loaded, root, project: args.project, ticket: args.ticket as Ticket, ...(traceparent && { traceparent }) });
      scheduler.submit(runId);
      return { run_id: runId, state: "queued", definitions: loaded.commit, resources: resources(runId) };
    },
  );

  tool<{ run_id: string }>(
    "run_get", "One run: its state, where it is, its pins, each step execution and any open gate; a failed or needs_person run adds diagnosis (what, fix: lines). run.outsideSteps holds the usage of the diagnosis call, which is no step but counts in the run's cost.", object({ run_id: RUN_ID }, ["run_id"]), true,
    async ({ run_id }) => {
      const run = await existing(run_id);
      const steps = await engine.store.steps(run_id);
      // Why a failed or needs_person run stopped and what to do, as the comments and the CLI say it.
      const diagnosis = run.finishedAt ? diagnose(await engine.store.events(run_id)) : null;
      return {
        run, position: await position(run), manifest: await engine.manifest(run_id), steps,
        gates: await openGates(run_id), resources: resources(run_id), ...(diagnosis && { diagnosis }),
      };
    },
  );

  tool<{ project?: string; state?: string; limit?: number }>(
    "run_list", "Runs, newest first. A run's outsideSteps holds the usage of its diagnosis call, which counts in its cost.",
    object({
      project: string("Only this project's runs."),
      state: string("Only runs in this state.", { enum: RUN_STATES }),
      limit: integer("Default 50.", { minimum: 1, maximum: 500 }),
    }),
    true,
    async ({ project, state, limit = 50 }) => {
      const runs = (await engine.store.runs())
        .filter((r) => (!project || bothNames(project).includes(r.project)) && (!state || r.state === state))
        .reverse();
      // The cap is why a queued run may be held; its reason is on the run.
      const spent = await engine.store.spent(Date.now() - 86_400_000);
      return { runs: runs.slice(0, limit), total: runs.length, daily_cap: { cap_usd: scheduler.dailyCapUsd ?? null, spent_last_24h_usd: spent } };
    },
  );

  tool<{ run_id: string; after_seq?: number; limit?: number }>(
    "run_events",
    "A run's journal events after after_seq. Poll with next_after_seq until finished is true. A run in state waiting needs gate_answer.",
    object({
      run_id: RUN_ID,
      after_seq: integer("The last seq already read. Default 0.", { minimum: 0 }),
      limit: integer("Default 200.", { minimum: 1, maximum: 1000 }),
    }, ["run_id"]),
    true,
    async ({ run_id, after_seq = 0, limit = 200 }) => {
      // The state is read first, so that finished is never true with events still unread.
      const run = await existing(run_id);
      const later = (await engine.store.events(run_id)).filter((e) => e.seq > after_seq);
      const events = later.slice(0, limit).map(({ runId: _, at, ...event }) => ({ ...event, at: new Date(at).toISOString() }));
      const more = later.length > events.length;
      return {
        run_id, state: run.state, events, next_after_seq: events.at(-1)?.seq ?? after_seq, more,
        finished: run.finishedAt !== null && !more,
      };
    },
  );

  tool<{ run_id: string }>(
    "run_cancel", "Ask a run to stop.", object({ run_id: RUN_ID }, ["run_id"]), false,
    async ({ run_id }, context) => {
      await atRest(run_id);
      return { run_id, state: await engine.cancel(run_id, traceparentOf(context)) };
    },
  );

  tool<{ run_id: string }>(
    "run_resume",
    "Drive a run that was left unfinished, such as after this server stopped. A finished run is left as it is.",
    object({ run_id: RUN_ID }, ["run_id"]), false,
    async ({ run_id }) => {
      const run = await existing(run_id);
      if (run.finishedAt === null) scheduler.submit(run_id);
      return { run_id, state: run.state };
    },
  );

  tool<{ run_id: string; from?: string }>(
    "run_retry",
    "Go on with a failed or needs_person run from a recorded checkpoint, as new journal events: finished steps are reused, so "
    + "their model calls are not paid for again. By default it goes on at the step that failed; from names an earlier finished "
    + "step to run again from. A step that reached its own turns or minutes goes on from the files it left; naming it in "
    + "from starts it over and pays for that work again. Poll run_events afterwards. A run that is parked, on a usage limit or an unreachable model, needs no retry; it goes on by itself.",
    object({ run_id: RUN_ID, from: string("A finished step of the run to start again from.") }, ["run_id"]),
    false,
    async ({ run_id, from }, context) => {
      await scheduler.settled(run_id);
      const { keep, from: at, continues } = await engine.retry(run_id, { ...(from && { from }), ...(traceparentOf(context) && { traceparent: traceparentOf(context)! }) });
      scheduler.submit(run_id);
      return { run_id, reused_steps: keep, from: at, ...(continues && { continues_kept_work: true }) };
    },
  );

  tool<Record<string, never>>(
    "gate_list", "The human gates waiting for an answer.", object({}), true,
    async () => ({ gates: await openGates() }),
  );

  tool<{ run_id: string; step: string; choice: string; comment?: string }>(
    "gate_answer",
    "Record a person's answer to a waiting gate, and let the run go on. Ask the person; do not choose for them. "
    + "Approving a plan (step approve) allows the protected files it lists, unless the project sets protectedOk \"typed\"; "
    + "then only allow: lines typed in comment count.",
    object({
      run_id: RUN_ID,
      step: string("The gate's step id."),
      choice: string("One of the gate's choices."),
      comment: string("What the person added."),
    }, ["run_id", "step", "choice"]),
    false,
    async ({ run_id, step, choice, comment }, context) => {
      await atRest(run_id);
      const run = await engine.store.run(run_id);
      // As the other routes do, the project as committed now; a broken checkout allows nothing extra.
      const project = run ? await definitions().then((d) => byEitherName(d.definitions.projects, run.project), () => undefined) : undefined;
      const traceparent = traceparentOf(context);
      const result = await answerWaiting(engine, { runId: run_id, step, choice, words: comment ?? "", project, ...(traceparent && { traceparent }) });
      if (result.outcome === "taken") throw result.error;
      scheduler.submit(run_id);
      return { run_id, step, choice, ...(result.allowed.length && { allowed: result.allowed }) };
    },
  );

  const LINK = object({
    ticket: string("The ticket that waits, such as CNV-77."),
    after: { type: "array", items: { type: "string" }, minItems: 1, description: "The tickets it waits for, of any project." },
  }, ["ticket", "after"]);
  tool<{ ticket: string; after: string[] }>(
    "ticket_link",
    "Make a ticket wait for others: its new runs do not start until it no longer does. Self-links, cycles and a delivered ticket are refused.",
    LINK, false,
    async ({ ticket, after }) => {
      const { added, already } = await addLinks(engine.store, (await definitions()).definitions, ticket, after, "mcp");
      return { added, already, ...(added.length && await underWay(engine.store, added[0]!.blocked) && { note: UNDER_WAY_NOTE }) };
    },
  );
  tool<{ ticket: string; after: string[] }>(
    "ticket_unlink", "Make a ticket no longer wait for these tickets.", LINK, false,
    async ({ ticket, after }) => ({ removed: await removeLinks(engine.store, (await definitions()).definitions, ticket, after) }),
  );
  tool<Record<string, never>>(
    "ticket_links", "Each open link: the ticket that waits (blocked) and the one it waits for (blocker).", object({}), true,
    async () => ({ links: openLinks(await engine.store.events(LINKS_RUN)) }),
  );

  tool<{ commit?: string }>(
    "workflow_list", "The workflows at a definitions commit, and the projects that use each.", object({ commit: COMMIT }), true,
    async (args) => {
      const { definitions, commit } = await valid(args.commit);
      return {
        commit,
        workflows: [
          ...Object.values(definitions.workflows).map((w) => ({ w, owner: undefined as string | undefined })),
          ...Object.entries(definitions.projectWorkflows ?? {}).flatMap(([owner, own]) => Object.values(own).map((w) => ({ w, owner }))),
        ].sort((a, b) => (a.w.id < b.w.id ? -1 : a.w.id > b.w.id ? 1 : (a.owner ?? "") < (b.owner ?? "") ? -1 : 1)).map(({ w, owner }) => ({
          id: w.id,
          title: workflowTitle(w),
          ...(owner && { project: owner }),
          steps: Object.entries(w.steps).map(([id, s]) => ({ id, kind: s.kind })),
          projects: Object.values(definitions.projects)
            .filter((p) => (!owner || bothNames(owner).includes(p.id)) && workflowsOf(p).includes(w.id)).map((p) => p.id).sort(),
        })),
      };
    },
  );

  tool<{ workflow?: string; project?: string; commit?: string; run_id?: string }>(
    "workflow_describe",
    "A workflow's graph as JSON and as Mermaid. With run_id, the graph that run uses, its live position and each step's numbers.",
    object({
      workflow: string("A workflow id. Needed without run_id."),
      project: string("The project whose own workflows (factory/workflows/<project>/) are seen too."),
      commit: COMMIT,
      run_id: RUN_ID,
    }),
    true,
    async (args) => {
      if (args.run_id) {
        if (args.commit) throw new Error("a run has its own definitions; give run_id or commit, not both");
        const run = await existing(args.run_id);
        if (args.workflow && args.workflow !== run.workflow) throw new Error(`run "${args.run_id}" runs the workflow "${run.workflow}"`);
        const { workflow } = await engine.bundle(args.run_id);
        const rows = await engine.store.steps(args.run_id);
        const steps: { [step: string]: StepNumbers } = {};
        for (const row of rows) {
          const sum = (steps[row.step] ??= {
            status: row.status, visits: 0, attempts: 0, durationMs: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, turns: 0,
          });
          sum.status = row.status;
          sum.visits++;
          sum.attempts += row.attempts;
          sum.durationMs += (row.finishedAt ?? Date.now()) - row.startedAt;
          sum.costUsd += row.costUsd;
          sum.inputTokens += row.inputTokens;
          sum.outputTokens += row.outputTokens;
          sum.turns += row.turns;
        }
        return {
          commit: run.definitions, graph: workflow, mermaid: mermaid(workflow, steps),
          run: { run_id: run.runId, state: run.state, position: await position(run), steps },
        };
      }
      if (!args.workflow) throw new Error("give a workflow id or a run_id");
      const { definitions, commit } = await valid(args.commit);
      if (args.project !== undefined && !byEitherName(definitions.projects, args.project)) throw new Error(`project "${args.project}" does not exist`);
      const workflow = args.project !== undefined ? workflowOf(definitions, args.project, args.workflow)
        : Object.hasOwn(definitions.workflows, args.workflow) ? definitions.workflows[args.workflow] : undefined;
      if (!workflow) throw new Error(`workflow "${args.workflow}" does not exist`);
      return { commit, graph: workflow, mermaid: mermaid(workflow) };
    },
  );

  tool<{ commit?: string }>(
    "definitions_validate",
    "Check factory/ at a commit, and list every error. It runs the definition files of that commit, so name only commits you trust.",
    object({ commit: COMMIT }), true,
    async (args) => {
      // The files as they are now, not the last good version the service runs with.
      const loaded = await loadDefinitions(root, { ...(args.commit && { commit: args.commit }), data: engine.dataDir });
      const errors = [...validate(loaded.definitions), ...(await check(loaded.definitions))];
      return { valid: !errors.length, commit: loaded.commit, errors };
    },
  );

  tool<{ commit?: string }>(
    "project_list", "The projects a ticket can be run in.", object({ commit: COMMIT }), true,
    async (args) => {
      const { definitions, commit } = await valid(args.commit);
      return {
        commit,
        projects: Object.values(definitions.projects).sort((a, b) => (a.id < b.id ? -1 : 1)).map((p) => ({
          id: p.id, repo: p.repo, workflow: p.workflow, labels: p.labels ?? {}, environment: p.environment,
          gates: p.gates?.map((g) => g.name) ?? [],
        })),
      };
    },
  );

  tool<{ by?: Group[]; since?: string; project?: string; workflow?: string; compare?: [string, string] }>(
    "stats_get",
    "The metrics of recorded runs: delivery rate, verify pass rate, fix rounds, review block rate, cost, tokens, duration and gate waits.",
    object({
      by: { type: "array", items: { type: "string", enum: [...GROUPS] }, minItems: 1, description: "Default: workflow." },
      since: string("A date, or a span such as 24h or 7d."),
      project: string("Only this project's runs."),
      workflow: string("Only this workflow's runs."),
      compare: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2, description: "Two definitions versions to set side by side: commits, or a plain folder's saved folder-… ids, which also get the files that differ." },
    }),
    true,
    async (args) => {
      const filter = {
        ...(args.since && { since: parseSince(args.since) }),
        ...(args.project && { project: args.project }),
        ...(args.workflow && { workflow: args.workflow }),
      };
      const result = args.compare
        ? await compare(engine.store, args.compare[0], args.compare[1], args.by, filter, { root, data: engine.dataDir })
        : await stats(engine.store, args.by, filter);
      return { ...result };
    },
  );

  // The read-only tools for questions about Conveyor, which answer in short text.
  for (const ask of askTools({ store: engine.store, artifacts: engine.artifacts, dataDir: engine.dataDir, root, ...(current && { definitions: current }), ...(scheduler.dailyCapUsd !== undefined && { dailyCapUsd: scheduler.dailyCapUsd }) })) {
    server.registerTool(
      ask.name,
      { description: ask.description, inputSchema: fromJsonSchema<{ [key: string]: unknown }>(ask.inputSchema as never), annotations: { readOnlyHint: true } },
      async (args) => ({ content: [{ type: "text" as const, text: await ask.answer(args) }] }),
    );
  }

  // Every run id and artifact name is checked before it becomes part of a path.
  const resource = (name: string, path: string, description: string, mimeType: string, read: (runId: string, artifact: string) => Promise<string>) => {
    for (const [i, scheme] of SCHEMES.entries()) server.registerResource(i ? `${name}-${scheme}` : name, new ResourceTemplate(`${scheme}://${path}`, { list: undefined }), { description, mimeType }, async (uri, variables) => {
      const runId = String(variables.run_id);
      const artifact = String(variables.name);
      if (!(await engine.store.run(runId)) || (variables.name !== undefined && !ARTIFACT.test(artifact))) throw new ResourceNotFoundError(uri.href);
      try {
        return { contents: [{ uri: uri.href, mimeType, text: await read(runId, artifact) }] };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ResourceNotFoundError(uri.href);
        throw error;
      }
    });
  };
  resource("run-manifest", "runs/{run_id}/manifest", "The inputs a run was pinned to.", "application/json",
    async (runId) => JSON.stringify(await engine.manifest(runId), null, 2));
  resource("run-journal", "runs/{run_id}/journal", "Every event of a run.", "application/json",
    async (runId) => JSON.stringify(await engine.store.events(runId), null, 2));
  resource("run-artifact", "runs/{run_id}/artifacts/{name}", "A log, transcript or input of a run, named in its journal.", "text/plain",
    (runId, name) => engine.artifacts.read(runId, name));

  return server;
}
