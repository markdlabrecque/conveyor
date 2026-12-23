// Real Docker: helpers to run graphs in containers and to look at what Conveyor left there.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { command, environment, SqliteJournal, workflow, type Manifest, type RunSpec, type StepDef } from "@conveyor/kernel";
import { commitAll, git, runsIn, sandbox, write, type Sandbox } from "../../kernel/test/support.ts";

export const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

/** Every container, network and volume that carries a run's label. */
export function objects(runId: string): string[] {
  const filter = ["--filter", `label=conveyor.run=${runId}`, "--format"];
  return [
    docker("ps", "--all", ...filter, "container {{.Names}}"),
    docker("network", "ls", ...filter, "network {{.Name}}"),
    docker("volume", "ls", ...filter, "volume {{.Name}}"),
  ].flatMap((out) => out.split("\n").filter(Boolean)).sort();
}

export { sandbox };
export const DOCKER = { CONVEYOR_EXECUTOR: "docker" };

/** A `convey run` of a graph written here, in real containers. */
export function runGraph(box: Sandbox, steps: { [id: string]: StepDef }, env: NodeJS.ProcessEnv = {}) {
  write(box.base, { "graph.json": JSON.stringify(workflow("probe", { title: "Probe", steps, flow: Object.keys(steps) })) });
  const result = box.cli(
    ["run", "--project", "greeter", "--ticket", box.ticket("SB-1"), "--graph", join(box.base, "graph.json")],
    { ...DOCKER, ...env },
  );
  const [run] = runsIn(result.out);
  if (!run) throw new Error(result.err + result.out);
  return { ...run, err: result.err };
}

export const step = (run: string) => command(run, { timeout: "2m" });

async function journal<T>(box: Sandbox, read: (store: SqliteJournal) => Promise<T>): Promise<T> {
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}

/** Each command step's output, by step. */
export const outputs = (box: Sandbox, runId: string) => journal(box, async (store) => {
  const finished = (await store.events(runId)).filter((e) => e.type === "step.finished" && e.payload.final);
  return Object.fromEntries(finished.map((e) => [e.step, e.payload.output])) as { [step: string]: { exitCode: number; output: string } };
});

export const manifest = (box: Sandbox, runId: string) =>
  journal(box, async (store) => (await store.events(runId))[0]!.payload.manifest as Manifest);

export const reason = (box: Sandbox, runId: string) => journal(box, async (store) => (await store.run(runId))!.reason ?? "");

/** Replaces the fixture's `node-24` environment, as a commit of the factory. */
export function useEnvironment(box: Sandbox, spec: Parameters<typeof environment>[1], files: { [path: string]: string } = {}): void {
  write(box.factory, {
    "factory/environments/node.ts": `import { environment } from "@conveyor/kernel";\nexport default environment("node-24", ${JSON.stringify(spec)});\n`,
    ...files,
  });
  commitAll(box.factory, "chore: change the environment");
}

/** What an executor is given for a run of the fixture's greeter. */
export function runSpec(box: Sandbox, runId: string): RunSpec {
  const repo = join(box.base, "greeter");
  return {
    runId, dir: join(box.data, "runs", runId), repo, baseCommit: git(repo, "rev-parse", "HEAD"),
    environment: environment("node-24", { image: "node:24-slim" }),
  };
}
