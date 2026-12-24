// Recordings of real runs of Seymour, a public repository, from the service's
// journal and artifacts: every event with its time, step inputs left out, long
// texts cut, author ids replaced. GH-85 was retried and later revised, GH-46 ran
// twice and GH-84 stopped at its turn limit.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Artifacts, SqliteJournal, type EventType } from "@conveyor/kernel";
import { scratch } from "../../kernel/test/scratch.ts";

export const RETRIED = "r-mxr23a48-1c6e5b";
export const REVISION = "r-mxr4f1eu-11770e";
export const OUT_OF_TURNS = "r-mxr4m9us-5259ab";
export const FIRST_46 = "r-mxovahwf-290a63";
export const SECOND_46 = "r-mxow8e7l-62ddea";
export const ALL = [FIRST_46, SECOND_46, RETRIED, REVISION, OUT_OF_TURNS];

interface Recorded { at: number; type: EventType; step?: string; attempt?: number; payload: { [key: string]: any } }
export interface Recording { runId: string; events: Recorded[]; artifacts: { [name: string]: string } }

export const recording = (runId: string): Recording =>
  JSON.parse(readFileSync(new URL(`./recordings/${runId}.json`, import.meta.url), "utf8")) as Recording;

/** A data folder holding these recordings, in a journal that says when each event happened. */
export async function replayed(recordings: Recording[]) {
  const dataDir = scratch("ask");
  let at = 0;
  const store = new SqliteJournal(join(dataDir, "journal.sqlite"), () => at);
  const artifacts = new Artifacts(dataDir);
  for (const run of recordings) {
    for (const { at: when, ...event } of run.events) {
      at = when;
      await store.append(run.runId, event);
    }
    for (const [name, text] of Object.entries(run.artifacts)) {
      const path = artifacts.path(run.runId, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  }
  return { dataDir, store, artifacts };
}
