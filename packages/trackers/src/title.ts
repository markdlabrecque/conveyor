// The title of a ticket's change request. Code reads the form from the ticket's words or the project's rule, never a model.
import type { Ticket, TrackingSettings } from "@conveyor/kernel";

type Titled = Pick<Ticket, "id" | "title"> & Partial<Pick<Ticket, "body" | "comments" | "labels">>;

const REQUEST = "(?:pull request|merge request|change request|PR|MR)";
/** A sentence that tells how to title the change request, up to the quoted form. One that only mentions a title is no instruction. */
const ASKS = new RegExp(
  "(?:^[\\s>#*+\\-\\d.)[\\]x]*|[.;] +)(?:please )?(?:"
  + `(?:title|name) (?:the |this |your |its )?${REQUEST}(?: title)?(?: as| with)?(?:\\*\\*)?:?`
  + `|(?:start|begin) (?:the |this |your |its )?${REQUEST}(?:'s)? title with`
  + `|(?:the )?(?:${REQUEST}(?:'s)? title|title of the ${REQUEST}) (?:(?:must|should|needs? to|has to) )?(?:be|starts?(?: with)?|begins?(?: with)?)`
  + `|(?:the )?${REQUEST}(?:'s)? title(?:\\*\\*)?:`
  + ")(?:\\*\\*)?\\s*(?:`([^`]{1,200})`|\"([^\"]{1,200})\"|“([^”]{1,200})”)(.*)$", "i");
/** What stands for the summary in a quoted form, such as "fix: <summary>" or "fix: ...". */
const STANDS_FOR_SUMMARY = /(?<=[:\]]\s*)(?:<[^<>]*>|\{[^{}]*\}|\.{3}|…|(?:a )?(?:short )?(?:summary|subject|description))$/i;
const SUMMARY_FOLLOWS = /^\s*(?:and|then|plus|followed by|\+)\s+(?:a |the )?(?:short |brief )?(?:summary|subject|description|title)\b/i;
/** The start of a conventional title: "fix: ", "feat(admin)!: ". */
const TYPED = /^[a-z]+(?:\([^()]*\))?!?:\s+/;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The words of a ticket that are its own: examples in code blocks and hidden comments are not instructions. */
const spoken = (text: string) => text.replace(/<!--[\s\S]*?-->/g, "").replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1.*$/gm, "");

/** The form the ticket asks for: a whole title, or the start of one. A comment is later than the body, so the newest one wins. */
function askedForm(ticket: Titled): { whole: string } | { start: string } | null {
  for (const text of [...(ticket.comments ?? [])].reverse().concat(ticket.body ?? "")) {
    for (const line of spoken(text).split(/\r?\n/)) {
      const found = ASKS.exec(line);
      if (!found) continue;
      const quoted = (found[1] ?? found[2] ?? found[3])!;
      const after = found[4]!;
      // Two forms to choose from, or a type left open, give no one form.
      if (/^\s*or\b/i.test(after) || /^\W*type\b/i.test(quoted)) continue;
      const start = quoted.replace(STANDS_FOR_SUMMARY, "");
      if (/[<>{}]/.test(start)) continue;
      if (start !== quoted || /[\s:\]]$/.test(quoted) || SUMMARY_FOLLOWS.test(after)) {
        if (start.trim()) return { start: oneLine(start) };
      } else if (start.trim()) return { whole: oneLine(start) };
    }
  }
  return null;
}

/** "fix: " and a summary, which starts in lower case unless its first word is a name: one in capitals, or one the ticket writes with a capital inside a sentence. */
function typed(start: string, subject: string, ticket: Titled): string {
  const summary = subject.replace(TYPED, "");
  const first = /^(?:A|\p{Lu}\p{Ll}+)(?=['’\s]|$)/u.exec(summary)?.[0];
  const isName = first && new RegExp(`[\\p{Ll},] ${first}\\b`, "u").test([ticket.body, ...(ticket.comments ?? [])].join("\n"));
  return `${start} ${first && !isName ? summary[0]!.toLowerCase() + summary.slice(1) : summary}`;
}

/**
 * The title of a ticket's change request: in the form the ticket asks for, else the project's pattern with a type from
 * its label map, else the ticket's own title.
 */
export function changeTitle(project: { tracking?: TrackingSettings }, ticket: Titled): string {
  const subject = oneLine(ticket.title) || ticket.id;
  const asked = askedForm(ticket);
  if (asked && "whole" in asked) return asked.whole;
  if (asked) return TYPED.test(`${asked.start} `) ? typed(asked.start, subject, ticket) : `${asked.start} ${subject}`;
  const rule = project.tracking?.title;
  if (!rule) return subject;
  const type = Object.entries(rule.types).find(([label]) => ticket.labels?.includes(label))?.[1] ?? rule.fallback;
  // The plain conventional form. A ticket already titled in it keeps the type a person chose.
  if (rule.pattern === "{type}: {subject}") return TYPED.test(subject) ? subject : typed(`${type}:`, subject, ticket);
  const number = /(\d+)$/.exec(ticket.id)?.[1] ?? ticket.id;
  return rule.pattern.replace(/\{(type|number|subject)\}/g, (_, name: string) => ({ type, number, subject })[name]!);
}
