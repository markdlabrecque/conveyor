import type { Json } from "@conveyor/kernel";

/**
 * What a planning role's answer must hold, as data in the start. A `files` entry ending in `/` is met by any listed
 * file under that folder, as a ticket that asks for tests names none.
 */
export interface Expects {
  /** The answer asks a question (needs_input with a question) when true, and does not when false. */
  asks: boolean;
  files?: string[];
  /** Files the answer must not list. */
  avoid?: string[];
  /** Phrases the answer must say, any case and not as the end of a longer name: `overdue(` is not met by `findOverdue(`. */
  says?: string[];
}

const strings = (value: Json): string[] => (typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []);

// Searched in the answer's own strings, not its JSON text, where a line break is the two characters `\n` and would make the
// next word look like the end of a longer name.
const said = (texts: string[], phrase: string): boolean => {
  const at = phrase.toLowerCase();
  return texts.some((text) => {
    for (let i = text.indexOf(at); i >= 0; i = text.indexOf(at, i + 1)) if (!/\w/.test(at[0]!) || !/\w/.test(text[i - 1] ?? "")) return true;
    return false;
  });
};

/** Every way the answer misses what the start expects; empty when it holds. */
export function missed(output: Json | null, expects: Expects): string[] {
  const out = (output && typeof output === "object" && !Array.isArray(output) ? output : {}) as { [k: string]: Json };
  const listed = Array.isArray(out.files) ? out.files.filter((f): f is string => typeof f === "string") : [];
  const asks = out.needs_input === true && typeof out.question === "string" && out.question.trim() !== "";
  const texts = strings(out).map((t) => t.toLowerCase());
  const problems: string[] = [];
  if (expects.asks && !asks) problems.push("the ticket cannot be planned without asking, and the answer does not ask a question");
  if (!expects.asks) {
    if (out.needs_input === true) problems.push("the ticket can be planned from the repository, and the answer asks a question instead");
    if (out.too_big) problems.push("the answer calls a small change too big");
  }
  for (const f of expects.files ?? []) {
    if (!(f.endsWith("/") ? listed.some((l) => l.startsWith(f)) : listed.includes(f))) problems.push(`the answer does not list ${f}`);
  }
  for (const f of expects.avoid ?? []) if (listed.includes(f)) problems.push(`the answer lists ${f}, which the change must not touch`);
  for (const w of expects.says ?? []) if (!said(texts, w)) problems.push(`the answer never says "${w}"`);
  return problems;
}
