// Where the bench keeps what it has measured. Results cost money to make, so they live in one folder that outlives a
// task's working copy, a reinstall and a version change, with a README beside them; what can be fetched or made again
// goes to the cache folder instead.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { namedFolder } from "@conveyor/kernel";

export interface BenchPlaces {
  /** Results, stops, the journal and each run's transcripts: kept for good. */
  data: string;
  /** Fetched source repositories, trial working copies and check workspaces: safe to delete. */
  scratch: string;
}

/** The lasting folder and its cache, from the XDG folders (`~/.local/share/conveyor/bench`, `~/.cache/conveyor/bench`). */
export function lastingPlaces(env: { XDG_DATA_HOME?: string | undefined; XDG_CACHE_HOME?: string | undefined } = process.env): BenchPlaces {
  return {
    data: join(namedFolder(env.XDG_DATA_HOME || join(homedir(), ".local", "share")), "bench"),
    scratch: join(namedFolder(env.XDG_CACHE_HOME || join(homedir(), ".cache")), "bench"),
  };
}

export const README = `# Conveyor bench results

What \`convey bench\` has measured. Every bench command saves its results here and reads them back, so a rerun pays
only for the trials not saved yet. Nothing here is deleted by Conveyor: not by a task ending, a reinstall, a version
change or the service's clean-up. This README is written by \`convey bench\`; edits to it are replaced.

## Where everything is

| What | Where |
| --- | --- |
| \`bench run\`: one file per case and trial | \`results/<definitions commit>[+<role>=<model>]/<case>-NNN.json\` |
| \`bench role\`: one file per start and trial | \`role/<definitions commit>/<role>=<model>/<case>.<start>-<start hash>-NNN.json\` |
| \`bench review\`: one file per labelled diff and trial | \`review/<definitions commit>/<model>/<item>-NNN.json\` |
| \`bench roles\`: the verdict report | \`roles/<definitions commit>.json\` |
| Runs stopped at the spend limit | \`stops/\` |
| \`bench run\`'s journal and each run's transcripts, as \`runId\` in a result names them | \`journal.sqlite\`, \`runs/<runId>/\` |
| \`bench role\`'s journal and transcripts | \`role-run/journal.sqlite\`, \`role-run/runs/<runId>/\` |
| Fetched source repositories, working copies, check workspaces (not kept; safe to delete) | \`~/.cache/conveyor/bench\` |

## Reading it

\`\`\`
convey bench compare <a> <b>    # two definitions commits, case by case
convey bench roles              # without --yes: the saved verdicts and what is left to run, sending nothing
convey bench review             # without --yes: scores the saved reviews, sending nothing
\`\`\`

Each result is JSON with \`costUsd\` at list price, \`durationMs\` and \`passed\` with its reason in \`why\`.

## Another folder

\`--data <dir>\` puts a run's results in \`<dir>/bench\` instead, for tests and throwaway runs. \`CONVEYOR_HOME\` does not
move them.
`;

/** Writes the README beside the results when it is missing or out of date. */
export async function keepReadme(data: string): Promise<void> {
  const file = join(data, "README.md");
  if (existsSync(file) && (await readFile(file, "utf8")) === README) return;
  await mkdir(data, { recursive: true });
  await writeFile(file, README);
}
