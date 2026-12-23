// What the Ask panel reads from an answer's stream and text. No DOM.

/** The stream's whole lines as events, and the unfinished rest. */
export function events(buffer) {
  const lines = buffer.split("\n");
  const rest = lines.pop();
  return { events: lines.filter((line) => line.trim()).map((line) => JSON.parse(line)), rest };
}

const TICKET = /^[A-Za-z]+-\d+$/;

/**
 * An answer's text as pieces, those naming a recorded run with its page's
 * address. A run id names its run. A ticket id names its newest run, unless two
 * projects have the ticket. `runs` is newest first, as /api/runs gives it.
 */
export function pieces(text, runs) {
  const pages = new Map(runs.map((run) => [run.runId, run.runId]));
  for (const ticket of new Set(runs.map((run) => run.ticket))) {
    const of = runs.filter((run) => run.ticket === ticket);
    if (TICKET.test(ticket) && new Set(of.map((run) => run.project.replace(/^conveyor$/, "foundry"))).size === 1) pages.set(ticket, of[0].runId);
  }
  const out = [];
  let plain = "";
  // Splitting on a capturing group puts the names at the odd places.
  text.split(/([\w-]+)/).forEach((part, index) => {
    const run = index % 2 ? pages.get(part) : undefined;
    if (run === undefined) return void (plain += part);
    if (plain) out.push({ text: plain });
    out.push({ text: part, href: `#/runs/${run}` });
    plain = "";
  });
  if (plain) out.push({ text: plain });
  return out;
}
