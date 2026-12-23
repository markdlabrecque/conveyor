// A folder for one test process. It goes when the process ends: passed, failed or stopped by a signal. A killed
// process's folder goes with the next one that makes its own.
import { tempFolder } from "@conveyor/kernel";

let listening = false;

export function scratch(name: string): string {
  if (!listening) {
    listening = true;
    // A signal that nothing handles ends a process without its exit handlers.
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) process.once(signal, () => process.exit(code));
    // A stopped test runner is gone before a busy test process sees its own signal: the next line it writes fails, and
    // node:test would end the process on that without its exit handlers.
    process.stdout.on("error", () => process.exit(1));
  }
  return tempFolder(name);
}
