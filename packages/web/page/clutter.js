// What the Measures charts leave folded, so that many runs stay readable. No DOM here, so the tests can import it.

/** The runs a bar chart starts with. */
export const NEWEST = 15;

/** A run's outcome: a delivered run is told apart by what became of its merge request. */
export const outcome = (run) => (run.state === "delivered" ? (run.outcome?.state ?? "open") : run.state);

// The rows of the results chart, in order. Delivered runs are one row, whatever became of their merge requests.
const ROWS = [
  ["delivered", ["merged", "open", "closed"]],
  ["needs_person"], ["failed"], ["cancelled"], ["waiting"], ["parked"], ["running"], ["queued"],
];
/** The exceptions: failed, cancelled, and stuck, which is a run that cannot go on now. */
const EXCEPTIONS = new Set(["needs_person", "failed", "cancelled", "waiting", "parked"]);

/** One row per outcome that has runs: its runs, its parts with their shares of all runs, and whether its tickets show before a click. */
export function resultRows(runs) {
  return ROWS.map(([key, outcomes = [key]]) => {
    const parts = outcomes.map((name) => {
      const these = runs.filter((r) => outcome(r) === name);
      return { outcome: name, runs: these, share: these.length / runs.length };
    }).filter((part) => part.runs.length);
    return { key, count: parts.reduce((n, part) => n + part.runs.length, 0), parts, open: EXCEPTIONS.has(key) };
  }).filter((row) => row.count);
}

/** The runs a bar chart draws, oldest first, and its button's text: null when there is nothing more to show. */
export function newestRuns(runs, all) {
  if (runs.length <= NEWEST) return { shown: runs, button: null };
  return all ? { shown: runs, button: `Show the newest ${NEWEST}` } : { shown: runs.slice(-NEWEST), button: `Show all ${runs.length} runs` };
}
