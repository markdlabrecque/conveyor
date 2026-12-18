// Dependency changes: which manifests and lockfiles a step changed, which
// packages that adds or changes, and what the engine's one fetch stage runs.
import { basename, dirname, posix } from "node:path";
import { git } from "./git.ts";
import type { Json, Schema } from "./types.ts";

export type Ecosystem = "npm" | "composer" | "cargo";
export type DependencyPolicy = "fetch-only" | "stop";

const FILES: { [file: string]: Ecosystem } = {
  "package.json": "npm", "package-lock.json": "npm", "npm-shrinkwrap.json": "npm",
  "composer.json": "composer", "composer.lock": "composer",
  "Cargo.toml": "cargo", "Cargo.lock": "cargo",
};

/** Files that can send a package manager somewhere else. A fetch reads them from the base commit. */
export const CONFIG_FILES = [".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmrc", ".cargo/config.toml", ".cargo/config", "auth.json"];

/** The registries each ecosystem's fetch may reach: the sandbox's presets of the same names. */
export const REGISTRY_PRESET: { [ecosystem in Ecosystem]: string } = { npm: "npm", composer: "composer", cargo: "crates" };

/** The lockfiles a fetch installs from: a folder without one is not installed. */
export const LOCKFILES: { [ecosystem in Ecosystem]: string[] } = {
  npm: ["package-lock.json", "npm-shrinkwrap.json"], composer: ["composer.lock"], cargo: ["Cargo.lock"],
};

/** The changed folders that hold a lockfile at `commit`. */
export async function lockedFolders(repository: string, commit: string, folders: Folder[]): Promise<Folder[]> {
  const found: Folder[] = [];
  for (const folder of folders) {
    for (const lock of LOCKFILES[folder.ecosystem]) {
      const path = folder.dir === "." ? lock : `${folder.dir}/${lock}`;
      if (await git(repository, "cat-file", "-e", `${commit}:${path}`).then(() => true, () => false)) {
        found.push(folder);
        break;
      }
    }
  }
  return found;
}

export interface Folder { ecosystem: Ecosystem; dir: string }

/** The folders whose manifest or lockfile is among the changed paths. */
export function changedFolders(paths: string[]): Folder[] {
  const seen = new Map<string, Folder>();
  for (const path of paths) {
    const ecosystem = FILES[basename(path)];
    if (!ecosystem) continue;
    const dir = dirname(path);
    seen.set(`${ecosystem}:${dir}`, { ecosystem, dir });
  }
  return [...seen.values()].sort((a, b) => `${a.ecosystem}:${a.dir}`.localeCompare(`${b.ecosystem}:${b.dir}`));
}

/** What the fetch stage runs in each folder: install scripts off, then build scripts with no network. */
export function stageCommands(folder: Folder): { fetch: string; build: string | null } {
  const cd = `cd ${JSON.stringify(folder.dir)} && `;
  switch (folder.ecosystem) {
    case "npm": return { fetch: `${cd}npm ci --ignore-scripts`, build: `${cd}npm rebuild` };
    case "composer": return { fetch: `${cd}composer install --no-scripts --no-plugins --no-interaction`, build: null };
    case "cargo": return { fetch: `${cd}cargo fetch --locked`, build: null };
  }
}

export interface PackageVersion { name: string; version: string }
export interface DependencyChanges {
  added: PackageVersion[];
  changed: { name: string; from: string; to: string }[];
  removed: PackageVersion[];
}

const isEmpty = (c: DependencyChanges) => !c.added.length && !c.changed.length && !c.removed.length;
export const noDependencyChanges = (c: DependencyChanges) => isEmpty(c);

/** Every package a file names, with the versions it names. Later entries of one name are kept as a list. */
export function packagesOf(file: string, text: string): Map<string, string> {
  const found = new Map<string, Set<string>>();
  const add = (name: string, version: string) => {
    if (!found.has(name)) found.set(name, new Set());
    found.get(name)!.add(version);
  };
  const base = basename(file);
  try {
    if (base === "package-lock.json" || base === "npm-shrinkwrap.json") {
      const lock = JSON.parse(text) as { packages?: { [path: string]: { version?: string; name?: string } }; dependencies?: { [name: string]: { version?: string } } };
      for (const [path, info] of Object.entries(lock.packages ?? {})) {
        const at = path.lastIndexOf("node_modules/");
        if (at < 0 || !info.version) continue;
        add(info.name ?? path.slice(at + "node_modules/".length), info.version);
      }
      for (const [name, info] of Object.entries(lock.dependencies ?? {})) if (info.version && !lock.packages) add(name, info.version);
    } else if (base === "composer.lock") {
      const lock = JSON.parse(text) as { [list: string]: { name: string; version: string }[] };
      for (const entry of [...(lock.packages ?? []), ...(lock["packages-dev"] ?? [])]) add(entry.name, entry.version);
    } else if (base === "Cargo.lock") {
      for (const block of text.split(/^\[\[package\]\]/m).slice(1)) {
        const name = /^name = "([^"]+)"/m.exec(block)?.[1];
        const version = /^version = "([^"]+)"/m.exec(block)?.[1];
        if (name && version) add(name, version);
      }
    } else if (base === "package.json") {
      const manifest = JSON.parse(text) as { [section: string]: { [name: string]: string } };
      for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        for (const [name, range] of Object.entries(manifest[section] ?? {})) add(name, range);
      }
    } else if (base === "composer.json") {
      const manifest = JSON.parse(text) as { [section: string]: { [name: string]: string } };
      for (const section of ["require", "require-dev"]) for (const [name, range] of Object.entries(manifest[section] ?? {})) add(name, range);
    } else if (base === "Cargo.toml") {
      let inside = false;
      for (const line of text.split("\n")) {
        const header = /^\[(.+)\]\s*$/.exec(line.trim());
        if (header) inside = /(^|\.)(dev-|build-)?dependencies$/.test(header[1]!);
        else if (inside) {
          const entry = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|\{.*?version\s*=\s*"([^"]*)")/.exec(line.trim());
          if (entry) add(entry[1]!, entry[2] ?? entry[3] ?? "*");
        }
      }
    }
  } catch {
    // A file that does not parse names no packages; the change is still reported by its file.
  }
  return new Map([...found].map(([name, versions]) => [name, [...versions].sort().join(", ")]));
}

/** The packages added, changed or removed between two versions of the same file. */
export function compareFiles(file: string, before: string | null, after: string | null): DependencyChanges {
  const a = before === null ? new Map<string, string>() : packagesOf(file, before);
  const b = after === null ? new Map<string, string>() : packagesOf(file, after);
  const out: DependencyChanges = { added: [], changed: [], removed: [] };
  for (const [name, version] of b) {
    const old = a.get(name);
    if (old === undefined) out.added.push({ name, version });
    else if (old !== version) out.changed.push({ name, from: old, to: version });
  }
  for (const [name, version] of a) if (!b.has(name)) out.removed.push({ name, version });
  return out;
}

const show = (repository: string, commit: string, path: string) =>
  git(repository, "show", `${commit}:${path}`).catch(() => null);

/** The manifest and lockfile paths that differ between two commits. */
export async function changedDependencyFiles(repository: string, from: string, to: string): Promise<string[]> {
  const names = (await git(repository, "diff", "--name-only", "-z", from, to, "--")).split("\0").filter(Boolean);
  return names.filter((path) => FILES[basename(path)]);
}

/**
 * The packages that differ between two commits. A lockfile names them all; a
 * manifest names only what the project asks for, so it is read where no
 * lockfile of its folder changed.
 */
export async function dependencyChanges(repository: string, from: string, to: string): Promise<DependencyChanges> {
  const files = await changedDependencyFiles(repository, from, to);
  const lockfiles = new Set(files.filter((f) => /lock|shrinkwrap/i.test(basename(f))).map((f) => dirname(f)));
  const total: DependencyChanges = { added: [], changed: [], removed: [] };
  for (const file of files) {
    const isLock = /lock|shrinkwrap/i.test(basename(file));
    if (!isLock && lockfiles.has(dirname(file))) continue;
    const part = compareFiles(file, await show(repository, from, file), await show(repository, to, file));
    const where = dirname(file) === "." ? "" : ` (${posix.normalize(dirname(file))})`;
    total.added.push(...part.added.map((p) => ({ ...p, name: p.name + where })));
    total.changed.push(...part.changed.map((p) => ({ ...p, name: p.name + where })));
    total.removed.push(...part.removed.map((p) => ({ ...p, name: p.name + where })));
  }
  return total;
}

/** One line a person reads, such as "adds left-pad 1.3.0; changes is-odd 2.0.0 to 3.0.0". */
export function describeChanges(changes: DependencyChanges): string {
  return [
    ...(changes.added.length ? [`adds ${changes.added.map((p) => `${p.name} ${p.version}`).join(", ")}`] : []),
    ...(changes.changed.length ? [`changes ${changes.changed.map((p) => `${p.name} ${p.from} to ${p.to}`).join(", ")}`] : []),
    ...(changes.removed.length ? [`removes ${changes.removed.map((p) => p.name).join(", ")}`] : []),
  ].join("; ");
}

/**
 * What a planner says when the change needs packages that no lockfile in the repository holds. A run has no network,
 * so an agent cannot install one or write its lockfile entry; naming them ends the run at that step, needing a person.
 */
export const MissingPackages: Schema = {
  type: "array", items: { type: "string" },
  description: "Leave out unless the change needs packages that no lockfile in the repository holds: their names only, such as left-pad.",
};

/**
 * The packages an agent named as missing that no lockfile at `commit` holds, in the order named. A name a lockfile
 * already holds is installed by the run, so it stops nothing.
 */
export async function missingPackages(repository: string, commit: string, output: Json): Promise<string[]> {
  const said = (output as { missing_packages?: Json } | null)?.missing_packages;
  if (!Array.isArray(said)) return [];
  const names = [...new Set(said.filter((n): n is string => typeof n === "string").map((n) => n.trim()).filter(Boolean))];
  if (!names.length) return [];
  const lockNames = new Set(Object.values(LOCKFILES).flat());
  const paths = (await git(repository, "ls-tree", "-r", "-z", "--name-only", commit)).split("\0").filter((p) => lockNames.has(basename(p)));
  const locked = new Set<string>();
  for (const path of paths) {
    const text = await show(repository, commit, path);
    if (text !== null) for (const name of packagesOf(path, text).keys()) locked.add(name);
  }
  return names.filter((name) => !locked.has(name));
}

/** A name npm may be asked to install: no flag, path, URL or version spec can ride in on an agent's words. */
export const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** Whether named packages can be installed by the one network stage: an npm project with a root lockfile, valid names. */
export async function installable(repository: string, commit: string, names: string[]): Promise<boolean> {
  if (!names.length || !names.every((n) => NPM_NAME.test(n))) return false;
  return git(repository, "cat-file", "-e", `${commit}:package-lock.json`).then(() => true, () => false);
}

/** What the stage runs to add packages no lockfile holds: install scripts off, then the lockfile holds them. */
export const installCommand = (names: string[]) => `npm install --save-exact --ignore-scripts --no-audit --no-fund ${names.join(" ")}`;

/** The step ended because it changed dependencies and the project's policy is to stop. */
export class DependencyStop extends Error {}
