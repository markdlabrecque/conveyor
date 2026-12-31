// What every MCP connection of one server process shares: the engine, the queue
// that drives its runs, and the factory repository. The MCP server objects are
// made per connection or per request and keep nothing of their own.
import { Scheduler, type Definitions, type Engine, type Loaded } from "@conveyor/kernel";

export interface Options {
  engine: Engine;
  /** The git repository holding factory/, or a plain factory folder. */
  root: string;
  /** Runs at once. */
  concurrency?: number;
  /** List-price dollars the last 24 hours may cost before no new run starts. Unset: no cap. */
  dailyCapUsd?: number;
  /** Checks that need more than the definitions' data, such as the live MCP servers against their lock. */
  check?: (definitions: Definitions) => Promise<string[]>;
  /** The definitions to use when no version is named: a service's plain folder's last good version. Unset: the files as they are. */
  current?: () => Promise<Loaded>;
  warn?: (message: string) => void;
}

export interface Conveyor {
  engine: Engine;
  root: string;
  scheduler: Scheduler;
  check: (definitions: Definitions) => Promise<string[]>;
  current?: () => Promise<Loaded>;
}

export function conveyor(options: Options): Conveyor {
  const warn = options.warn ?? ((message: string) => console.error(`warning: ${message}`));
  return {
    engine: options.engine,
    root: options.root,
    check: options.check ?? (async () => []),
    ...(options.current && { current: options.current }),
    scheduler: new Scheduler(options.engine, {
      ...(options.concurrency !== undefined && { concurrency: options.concurrency }),
      ...(options.dailyCapUsd !== undefined && { dailyCapUsd: options.dailyCapUsd }),
      onError: (error) => warn(`a run stopped: ${error.message}`),
    }),
  };
}
