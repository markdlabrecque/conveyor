import type { Artifacts, JournalStore } from "@foundry/kernel";

/** What the tools read. Nothing here is written to. */
export interface Source {
  store: JournalStore;
  artifacts: Artifacts;
  /** The service's data folder, which holds health.json. */
  dataDir: string;
  /** The git repository holding factory/. Only its HEAD is ever read. */
  root: string;
  dailyCapUsd?: number;
}
