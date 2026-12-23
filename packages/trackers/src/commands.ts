// The commands people give Foundry in ticket comments, and the one rule for who
// may: a comment counts only when its author is, by the tracker's own id, one of
// the project's approvers, it was never edited and it is not Foundry's own.
// Reading is pure. What a command does, and what has already been used, is the
// caller's: the review follow-up reads its own commands through the same reader.
import type { TicketComment } from "@foundry/kernel";

export type Command =
  | { name: "approve"; plan: string; /** The lines after the first: they may carry `allow: path` lines. */ note?: string }
  | { name: "reject"; reason: string }
  | { name: "answer"; text: string }
  | { name: "cancel" }
  /** On a delivered change request: revise it. The text, when there is any, says what to change. */
  | { name: "revise"; text: string };

/** What Foundry writes into its own comments. */
export const OWN_MARK = "<!-- foundry-";

/** Whether Foundry wrote this text, under either product name. */
export const isOwnText = (body: string): boolean => /<!-- (?:foundry|conveyor)-/.test(body);

/** The hidden mark of one of Foundry's comments, `what` being such as `comment: <key>`, as either name writes it. */
export const holdsMark = (body: string, what: string): boolean => ["foundry", "conveyor"].some((name) => body.includes(`<!-- ${name}-${what} -->`));

/** The key at the end of a change request's description, under either name. */
export const OWN_KEY = /\n*<!-- (?:foundry|conveyor)-key: (\S+) -->\s*$/;

// The new command word is convey, the name of the new command line.
const FIRST_LINE = /^\/(?:foundry|convey)[ \t]+([a-z]+)[ \t]*([^\n]*)/;

/** Whether a comment is meant as a command, also one that parseCommand cannot read. */
export const meansCommand = (body: string): boolean => /^\/(?:foundry|convey)\b/.test(body.trimStart());

/** Foundry's own approve, cancel and revise commands: they are for Foundry, and an agent reading them takes their allow line as scope. */
export const isFoundryCommand = (body: string): boolean => /^\/(?:foundry|convey)[ \t]+(approve|cancel|revise)\b/.test(body.trimStart());

/** The command a comment gives, or null. It is the comment's first line, so a quote or a mention is never one. */
export function parseCommand(body: string): Command | null {
  const text = body.replace(/\r\n/g, "\n").trimStart();
  const found = FIRST_LINE.exec(text);
  if (!found) return null;
  const [, name, rest] = found as unknown as [string, string, string];
  // Reasons and answers may go on over several lines.
  const all = text.slice(found[0].length - rest.length).trim();
  switch (name) {
    case "approve": {
      if (!/^[0-9a-f]{6,64}$/.test(rest.trim())) return null;
      const note = text.slice(found[0].length).trim();
      return note ? { name, plan: rest.trim(), note } : { name, plan: rest.trim() };
    }
    case "reject": return all ? { name, reason: all } : null;
    case "answer": return all ? { name, text: all } : null;
    case "revise": return { name, text: all };
    case "cancel": return rest.trim() ? null : { name };
    default: return null;
  }
}

/** Whole comments that approve the waiting plan, for a project whose approvers use plain words. Matched in code, never by a model. */
export const APPROVAL_PHRASES: readonly string[] = ["plan approved", "approved", "approve the plan", "approved, go ahead", "lgtm", "looks good to me"];

/** Whether the whole comment is one of the phrases, ignoring case, spacing and a closing full stop or exclamation mark. */
export const isPlainApproval = (body: string): boolean =>
  APPROVAL_PHRASES.includes(body.trim().replace(/\s+/g, " ").replace(/[.!]+$/, "").toLowerCase());

export interface ReadOptions {
  /** The tracker ids of the logins that may command. */
  approvers: ReadonlySet<string>;
  /** Comments written before this moment, in milliseconds, are not read. */
  from: number;
  /** Comments written after this moment, in milliseconds, are not read. */
  until?: number;
  /** Ids of the comments already used. */
  used: ReadonlySet<string>;
  /** Set to read a plain-words approval as /foundry approve of this plan. */
  plainApproval?: string;
}

export interface Given { comment: TicketComment; command: Command }

/** The comments that count, oldest first, whether or not they give a command. */
export function readTrusted(comments: readonly TicketComment[], options: ReadOptions): TicketComment[] {
  // A tracker keeps whole seconds, so a comment is as old as its second.
  const from = Math.floor(options.from / 1000) * 1000;
  return comments
    .filter((c) =>
      options.approvers.has(c.authorId) && !c.edited && !options.used.has(c.id) && !isOwnText(c.body)
      && c.createdAt >= from && (options.until === undefined || c.createdAt <= options.until))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id, "en", { numeric: true }));
}

/** The commands of trusted comments, oldest first. */
export function readCommands(comments: readonly TicketComment[], options: ReadOptions): Given[] {
  return readTrusted(comments, options).flatMap((comment) => {
    const command = parseCommand(comment.body)
      ?? (options.plainApproval && isPlainApproval(comment.body) ? ({ name: "approve", plan: options.plainApproval } as const) : null);
    return command ? [{ comment, command }] : [];
  });
}
