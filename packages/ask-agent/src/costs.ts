// What each question cost, in a file of its own: the time, the tools used and
// the money. Never the question or the answer, and never the run journal.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface Cost {
  /** When the question was asked. */
  at: string;
  /** How long it took. */
  ms: number;
  tools: string[];
  /** List price. */
  costUsd: number;
  /** Claude Code ended without reporting a cost: costUsd is then the question's whole limit, so a limit still holds. */
  estimated?: true;
}

export const costFile = (dataDir: string) => join(dataDir, "ask-costs.jsonl");

export async function record(dataDir: string, cost: Cost): Promise<void> {
  const file = costFile(dataDir);
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(cost)}\n`);
}

/** What the questions of the last 24 hours cost. */
export async function spentLast24h(dataDir: string, now = Date.now()): Promise<number> {
  const text = await readFile(costFile(dataDir), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text.split("\n").reduce((sum, line) => {
    try {
      const cost = JSON.parse(line) as Cost;
      return Date.parse(cost.at) > now - 86_400_000 ? sum + cost.costUsd : sum;
    } catch {
      return sum;
    }
  }, 0);
}
