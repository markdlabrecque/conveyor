// The installed service's own factory: a plain folder in its data folder, outside every checkout, so an upgrade
// never drops a project. That this file is in a version's copy is also how a rollback tells the version uses it.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { factoryFolder, factoryHolder, RELATIVE_TO } from "@conveyor/kernel";

/** Where a service keeps its factory, unless --factory names another. */
export const localFactory = (data: string): string => join(data, "factory");

/** A fill that has not yet survived a start: the next start discards it and fills again. */
const UNCONFIRMED = ".unconfirmed";
/** What the first fill copies. Not bench/: the bench reads it from a checkout. */
const PARTS = ["projects", "environments", "agents", "workflows"];

/** Whether the version in this copy keeps its factory in the local folder. */
export const usesLocalFactory = (copy: string): boolean => existsSync(join(copy, "packages", "cli", "src", "local-factory.ts"));

/** Whether the version in this copy can load a plain factory folder at all. */
export function readsPlainFolders(copy: string): boolean {
  try {
    return readFileSync(join(copy, "packages", "kernel", "src", "load.ts"), "utf8").includes("isPlainFactory");
  } catch {
    return false;
  }
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Whether a path is inside the data folder's versions/: a copy of Conveyor, as an older `convey` names it in the unit. */
const inVersions = (data: string, path: string): boolean => real(path).startsWith(real(join(data, "versions")) + sep);

/** The factory a person named, or null when none was: a version copy and the local folder itself count as none. */
export function namedFactory(data: string, factory: string | null | undefined): string | null {
  if (!factory || inVersions(data, factory) || real(factory) === real(localFactory(data))) return null;
  return resolve(factory);
}

interface Versions { current: string; previous: string | null }

/** The copy a first fill takes from: the one that ran before this start when it is kept, else the current one (a fresh install). */
export function fillSource(data: string, state: Versions): string {
  const copy = (commit: string) => join(data, "versions", commit.slice(0, 12));
  return state.previous && existsSync(copy(state.previous)) ? copy(state.previous) : copy(state.current);
}

/** Fills `to` from the factory of the copy `from`, whole or not at all. Refuses a folder that exists: it is never overwritten. */
export function fillLocal(from: string, to: string): void {
  if (existsSync(to)) throw new Error(`${to} exists: it is never overwritten`);
  const source = factoryFolder(from);
  if (!existsSync(source)) throw new Error(`${from} has no factory to fill ${to} from`);
  const temp = `${to}.filling-${process.pid}`;
  rmSync(temp, { recursive: true, force: true });
  try {
    mkdirSync(temp, { recursive: true });
    for (const name of readdirSync(source)) {
      if (PARTS.includes(name) || name.startsWith("mcp")) cpSync(join(source, name), join(temp, name), { recursive: true });
    }
    writeFileSync(join(temp, UNCONFIRMED), "");
    writeFileSync(join(temp, RELATIVE_TO), `${resolve(from)}\n`);
    renameSync(temp, to);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export const isConfirmed = (dir: string): boolean => existsSync(dir) && !existsSync(join(dir, UNCONFIRMED));
export const confirmFill = (dir: string): void => rmSync(join(dir, UNCONFIRMED), { force: true });
/** Removes a fill that has not survived a start, so the next start fills it again. A confirmed folder is left alone. */
export function discardUnconfirmed(dir: string): void {
  if (existsSync(join(dir, UNCONFIRMED))) rmSync(dir, { recursive: true, force: true });
}

/**
 * The factory `serve` reads. A --factory inside the versions folder is how the unit names "none": the local folder is
 * used, filled first when it is missing or was never confirmed, and the copy stays an alias whose lock is held too, so
 * an older `convey`'s health check and status find this process. Any other factory is used as it is.
 */
export function serveFactory(named: string, data: string): { root: string; alias?: string; filled?: boolean } {
  if (!inVersions(data, named)) return { root: named };
  const root = localFactory(data);
  // Never a fill another process serves from: that process's start refuses this one.
  if (!(existsSync(root) && factoryHolder(root))) discardUnconfirmed(root);
  if (existsSync(root)) return { root, alias: named };
  let state: Versions | null = null;
  try {
    state = JSON.parse(readFileSync(join(data, "service.json"), "utf8")) as Versions;
  } catch {
    // No state: a unit written by hand. The copy it names is the source.
  }
  fillLocal(state ? fillSource(data, state) : named, root);
  return { root, alias: named, filled: true };
}
