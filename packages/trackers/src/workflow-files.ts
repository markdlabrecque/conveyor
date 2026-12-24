// GitHub refuses a push that changes a file under .github/workflows from an app without the workflows permission, so a
// run whose change needs one would be paid for and then fail at delivery. Code finds the need, never a model: first in
// the ticket's own words, before a run is made, then in the files a plan lists, before anything is built.
import { matchesPaths, protectedFiles, type Forge, type Ticket } from "@conveyor/kernel";

const VERB = "(?:add|create|write|change|edit|update|modify|extend|rename|remove|delete|fix|pin|bump|set up|introduce)";
const ACTIONS = "(?:github actions?\\b|(?:github|ci|actions) (?:workflow|job|pipeline|config\\w*)s?\\b|workflow files?\\b)";
/** What asks for a change of a workflow file, with or without its path. */
const ASKS = [
  /\S*\.github\/workflows\b[^\s`'"),;]*/i,
  /\b(?:CI|GitHub Actions)\b[^.]{0,30}\bruns?\b[^.]{0,30}\bon\b[^.]{0,30}\b(?:push|pull request|branch|tag|schedule)\w*(?: to [\w./-]+)?/i,
  /\brun (?:the )?(?:CI|GitHub Actions)\b[^.]{0,20}\bon\b[^.]{0,40}/i,
  /\bruns? (?:the |all )?checks on (?:every |each |all )?(?:push|pull request)\w*(?: to [\w./-]+)?/i,
  new RegExp(`\\b${VERB}\\b[^.]{0,60}?\\b${ACTIONS}`, "i"),
];
/** A line that says to leave something alone asks for no change of it. */
const LEAVES = /\b(?:do not|don't|must not|never|without|unchanged|no changes?|out of scope|not in scope|leave|stays? as)\b/i;
const LEFT_OUT = /^\W*(?:out of scope|not in scope|non-goals?)\W*$/i;

/** The words of the ticket that ask for a change under .github/workflows, or null. */
export function asksForWorkflowChange(ticket: Pick<Ticket, "title" | "body">): string | null {
  let leftOut = false;
  for (const line of [ticket.title, ...ticket.body.split("\n")]) {
    // A heading "Out of scope" holds for the list under it.
    if (LEFT_OUT.test(line)) { leftOut = true; continue; }
    if (leftOut && (!line.trim() || /^\s*(?:[-*+]|\d+[.)])\s/.test(line))) continue;
    leftOut = false;
    if (LEAVES.test(line)) continue;
    for (const pattern of ASKS) {
      const found = pattern.exec(line)?.[0].replace(/[`<>]/g, "").replace(/[\s.]+$/, "").trim();
      if (found) return found.slice(0, 120);
    }
  }
  return null;
}

/** The files of a plan that are under .github/workflows, as the plan lists them. */
export const workflowFiles = (files: readonly string[]): string[] =>
  protectedFiles({}, files).filter((f) => matchesPaths([".github/workflows", ".github/workflows/**"], f));

/** Why this ticket cannot be delivered, or null. The forge is asked only about a ticket whose words ask for such a change. */
export async function workflowRefusal(forge: Pick<Forge, "workflowsRefused">, ticket: Pick<Ticket, "title" | "body" | "revise">): Promise<{ why: string; words: string } | null> {
  // A revision's body holds the diff and the plan of the delivered change, which are not what it asks for.
  if (ticket.revise) return null;
  const words = asksForWorkflowChange(ticket);
  const why = words && (await forge.workflowsRefused?.());
  return words && why ? { why, words } : null;
}
