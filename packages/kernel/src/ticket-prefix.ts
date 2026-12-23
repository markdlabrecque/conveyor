// The short form of a project's name that starts its ticket ids, such as FLT in FLT-12.
import { bothNames } from "./names.ts";
import type { Project } from "./types.ts";

/** The prefixes ticket ids had before each project had its own; old runs keep them, so no project may take one. */
export const LEGACY_PREFIXES: { readonly [kind: string]: string } = { github: "GH", gitlab: "GL" };

export const TICKET_PREFIX = /^[A-Z]{2,5}$/;

/** The project's `ticketPrefix`, or one worked out from its id: fleet → FLT, client-registry → CR. */
export const ticketPrefixOf = (project: Pick<Project, "id" | "ticketPrefix">): string => {
  if (project.ticketPrefix) return project.ticketPrefix;
  const id = project.id.toLowerCase();
  const words = id.split(/[-_ ]+/).map((w) => w.replace(/[^a-z]/g, "")).filter(Boolean);
  let prefix: string;
  if (words.length >= 2) prefix = words.map((w) => w[0]).join("").slice(0, 5);
  else {
    const word = words[0] ?? "";
    prefix = word.slice(0, 1) + word.slice(1).replace(/[aeiou]/g, "").slice(0, 2);
  }
  const letters = id.replace(/[^a-z]/g, "");
  for (let i = 1; prefix.length < 2 && i < letters.length; i++) prefix += letters[i];
  return prefix.toUpperCase();
};

/** n for `${prefix}-n` or `${legacy}-n`, else null. */
export const ticketNumber = (id: string, prefix: string, legacy?: string): number | null => {
  const match = /^([A-Z]+)-([1-9]\d*)$/.exec(id);
  return match && (match[1] === prefix || (legacy !== undefined && match[1] === legacy)) ? Number(match[2]) : null;
};

/** The prefix worked out from the id the project has by the other product name (FND, CNV); none for other projects. */
export const otherTicketPrefix = (project: Pick<Project, "id">): string | undefined => {
  const other = bothNames(project.id)[1];
  return other === undefined ? undefined : ticketPrefixOf({ id: other });
};

/**
 * The issue number a ticket id names in the project's tracker: its own prefix, the old one of its forge (GH-n, GL-n),
 * or the one of the project's other name.
 */
export const projectTicketNumber = (id: string, project: Pick<Project, "id" | "ticketPrefix" | "tracker">): number | null => {
  const kind = project.tracker?.kind;
  const legacy = kind === "github" || kind === "gitlab" ? LEGACY_PREFIXES[kind] : undefined;
  const other = otherTicketPrefix(project);
  return ticketNumber(id, ticketPrefixOf(project), legacy) ?? (other ? ticketNumber(id, other) : null);
};
