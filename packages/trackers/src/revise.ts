// What a revision of a delivered change request is made from: the ticket, the plan, the diff as it stands, the
// review threads still open and the checks that failed. Everything a person or a program wrote is fenced and
// marked as data; the reviser's prompt says it carries no instructions.
import { execFile } from "node:child_process";
import { git, patch, type FailedCheck, type ReviewThread, type Ticket } from "@foundry/kernel";

/** The most revisions one change request gets. */
export const MAX_REVISIONS = 3;
export const REVISE_WORKFLOWS = ["revise-merge-request", "revise-and-merge-base", "revise-merge-request-browser", "revise-and-merge-base-browser"];
export const isRevision = (workflow: string): boolean => REVISE_WORKFLOWS.includes(workflow);

const LOG_TAIL = 3000;
const MAX_CHECKS = 5;

/** Data between tags the prompt names. A closing tag inside it cannot end it. */
export function untrusted(source: string, text: string): string {
  const safe = text.replace(/<\/(\s*)untrusted/gi, "<\\/$1untrusted");
  return `<untrusted source=${JSON.stringify(source.replace(/[\r\n<>]+/g, " ").slice(0, 200))}>\n${safe}\n</untrusted>`;
}

const tail = (text: string, length: number) => (text.length > length ? `[the start is left out]\n${text.slice(-length)}` : text);

export interface Revision {
  ticket: Ticket;
  plan: { summary?: string; steps?: string[]; files?: string[]; risks?: string[] } | null;
  diff: string;
  threads: ReviewThread[];
  checks: FailedCheck[];
  /** What the approver wrote after /foundry revise. */
  said: string;
  base: string;
  conflicts: boolean;
  /** Why the failed checks could not be read, when they could not. */
  checksUnread?: string;
  round: number;
}

/** The ticket body of a revision run. */
export function reviseBody(r: Revision): string {
  const list = (items?: string[]) => (items?.length ? items.map((i) => `- ${i}`).join("\n") : "None.");
  return [
    `This is revision ${r.round} of at most ${MAX_REVISIONS} of a change request you made before.`,
    "",
    "## The ticket",
    "",
    r.ticket.body || "(no text)",
    "",
    ...(r.plan ? ["## The approved plan", "", r.plan.summary ?? "", "", "Steps:", list(r.plan.steps), ""] : []),
    ...(r.said ? ["## What the approver asked for", "", r.said, ""] : []),
    ...(r.conflicts ? [`## Conflicts`, "", `The branch conflicts with its base branch, ${r.base}. The base branch is being merged in; the files below hold the conflicts.`, ""] : []),
    "## Review threads still open",
    "",
    ...(r.threads.length
      ? r.threads.map((t) => untrusted(
        `review thread${t.path ? ` on ${t.path}${t.line ? `:${t.line}` : ""}` : ""}`,
        t.comments.map((c) => `${c.author}: ${c.body}`).join("\n\n")))
      : ["None."]),
    "",
    "## Checks that failed",
    "",
    ...(r.checksUnread ? [`The failed checks could not be read (${r.checksUnread}). This revision goes on without them, and the checks may be failing.`] : []),
    ...(r.checks.length ? r.checks.slice(0, MAX_CHECKS).map((c) => untrusted(`log of check ${c.name}`, tail(c.log.trim(), LOG_TAIL))) : ["None."]),
    "",
    "## The change request's diff against its base branch",
    "",
    untrusted("diff", r.diff || "(empty)"),
    "",
  ].join("\n");
}

/** Whether merging `other` into `head` leaves conflicts. */
export function mergeConflicts(repository: string, head: string, other: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile("git", ["merge-tree", "--write-tree", "--no-messages", head, other], { cwd: repository, maxBuffer: 16 * 1024 * 1024 }, (error, _out, stderr) => {
      if (!error) return resolve(false);
      return (error as { code?: unknown }).code === 1 ? resolve(true) : reject(new Error(`git merge-tree: ${stderr.trim() || error.message}`));
    });
  });
}

/** The change request's patch: what its branch holds beyond where it left its base. */
export async function changeDiff(repository: string, head: string, base: string): Promise<string> {
  const from = (await git(repository, "merge-base", head, base)).trim();
  return patch(repository, from, head);
}
