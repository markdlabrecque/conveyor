import type { Artifacts, JournalStore } from "@conveyor/kernel";

/** The Ask panel's own limits and spending, counted apart from the runs'. */
export interface Chat {
  model: string;
  turns: number;
  /** The most one question may cost. */
  usd: number;
  minutes: number;
  /** What its questions may cost in 24 hours. Null is no limit. */
  limitUsd: number | null;
  /** What its questions of the last 24 hours cost, the one under way not included. */
  spentUsd: number;
}

/** What the tools read. Nothing here is written to. */
export interface Source {
  store: JournalStore;
  artifacts: Artifacts;
  /** The service's data folder, which holds health.json. */
  dataDir: string;
  /** The git repository holding factory/, of which only HEAD is read; or a plain factory folder, read as it is now. */
  root: string;
  dailyCapUsd?: number;
  /** Given by the Ask agent, whose tools then answer about the chat too. */
  chat?: () => Promise<Chat>;
}
