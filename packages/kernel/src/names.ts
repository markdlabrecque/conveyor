// Foundry is being renamed to Conveyor. What is stored or read outside the code is accepted under either name and
// written under the old one, so that a ticket, a run or an install that already carries one name goes on under
// code that knows the other. Where both are set, the new name's value is the newer one and wins.
import { existsSync } from "node:fs";
import { join } from "node:path";

// The separators of labels (a:b), branches (a/b) and Docker labels (a.b). A dash is left out, so that a
// project such as foundry-pilot is never taken for another.
const PAIRED = /^(foundry|conveyor)(?=$|[:/.])/;

/** A name as given, then as the other product name spells it; only itself when it starts with neither. */
export function bothNames(name: string): string[] {
  return PAIRED.test(name) ? [name, name.replace(PAIRED, (found) => (found === "foundry" ? "conveyor" : "foundry"))] : [name];
}

export const hasEitherName = (list: readonly string[], name: string): boolean => bothNames(name).some((n) => list.includes(n));

/** The entry of a table of definitions under this id, or under the id it has by the other name. */
export function byEitherName<T>(table: { readonly [id: string]: T }, id: string): T | undefined {
  const found = bothNames(id).find((n) => Object.hasOwn(table, n));
  return found === undefined ? undefined : table[found];
}

/** The ids a project's runs are stored under. An id that another project holds is that project's alone. */
export const projectIds = (projects: { readonly [id: string]: unknown }, id: string): string[] =>
  bothNames(id).filter((n) => n === id || !Object.hasOwn(projects, n));

/** `CONVEYOR_name`, or `FOUNDRY_name`. */
export const namedEnv = (name: string, env: NodeJS.ProcessEnv = process.env): string | undefined =>
  env[`CONVEYOR_${name}`] || env[`FOUNDRY_${name}`];

/** Removes a secret or setting from the environment under both names. */
export function dropEnv(name: string, env: NodeJS.ProcessEnv = process.env): void {
  delete env[`FOUNDRY_${name}`];
  delete env[`CONVEYOR_${name}`];
}

/** `parent/foundry`, or `parent/conveyor` once only that one exists. `dot` is for the hidden folder in a checkout. */
export function namedFolder(parent: string, dot: "" | "." = ""): string {
  const old = join(parent, `${dot}foundry`);
  const renamed = join(parent, `${dot}conveyor`);
  return !existsSync(old) && existsSync(renamed) ? renamed : old;
}
