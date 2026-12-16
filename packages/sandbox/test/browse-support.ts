// The browser step on real Docker, shared by the journeys beside it: the old and the new commit are each made a run
// container, and the step is run as the engine runs it.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Artifacts, runBrowser, parseTicket, type BrowserOutput, type BrowserSettings, type BrowsePage, type Environment } from "@foundry/kernel";
import { DockerExecutor } from "@foundry/sandbox";
import { docker } from "./support.ts";

/** The containers a run left, which are those labelled with its id or `<id>-before`: another engine on this computer has runs of its own. */
export const containers = (runId: string) => docker("ps", "--all", "--filter", "label=foundry.run", "--format", '{{.Names}} {{index .Labels "foundry.run"}}')
  .split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string])
  .filter(([, label]) => label === runId || label.startsWith(`${runId}-`)).map(([name]) => name);

export async function browse(options: { repository: string; settings: BrowserSettings; environment: Environment; pages: BrowsePage[]; egress?: string[]; cacheDir?: string; minutes?: number }, from: string, to: string): Promise<{ output: BrowserOutput; artifacts: Artifacts; id: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), "foundry-browser-data-"));
  const executor = new DockerExecutor({ cacheDir: options.cacheDir ?? mkdtempSync(join(tmpdir(), "foundry-cache-")) });
  const env = options.environment;
  const described = await executor.describe?.(env);
  const prepare = async (runId: string, commit: string) => {
    const dir = join(dataDir, runId);
    mkdirSync(dir, { recursive: true });
    const workspace = await executor.prepare({ runId, project: "browser-journey", dir, repo: options.repository, baseCommit: commit, environment: env, image: described?.image ?? null, ...(options.egress && { egress: options.egress }) });
    await workspace.setup?.();
    return workspace;
  };
  const id = `browser-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const workspace = await prepare(id, to);
  const artifacts = new Artifacts(dataDir);
  try {
    const { output } = await runBrowser({
      runId: id, settings: options.settings, ticket: parseTicket({ id: "T-1", title: "Lookup", body: "Show the lookup by email.", labels: [], source: { kind: "local" } } as any),
      plan: { pages: options.pages, points: [] }, implement: null,
      baseCommit: from, head: to, repository: options.repository, workspace, artifacts, signal: AbortSignal.timeout((options.minutes ?? 8) * 60_000),
      makeBase: (commit) => prepare(`${id}-before`, commit),
    });
    return { output, artifacts, id };
  } finally {
    await workspace.dispose();
  }
}

