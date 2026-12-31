// The checks a site project's run makes before anything costs money: the snapshot folder and the page list are in
// place. Every problem is listed at once; nothing falls back to empty data or to pages found some other way.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Project, SiteSettings } from "./types.ts";

/** Where the page list is, at the run's base commit. */
export const PAGE_LIST = ".claude/ab-screenshot.json";
/** A page name is used as a file name: no slash, no leading dot, no "..". */
const PAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface Page { name: string; path: string }
export interface Preflight { passed: boolean; problems: string[]; snapshot: string; pages: Page[] }

/** The project's site settings with their defaults filled in, or null when it has none. */
export function siteOf(project: Project, env: NodeJS.ProcessEnv = process.env): Required<SiteSettings> | null {
  if (!project.site) return null;
  const data = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return { tablePrefix: project.site.cms === "drupal" ? "" : "wp_", snapshot: join(data, "conveyor-snapshots", project.id), ...project.site };
}

const statOf = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};

/** What is missing from a snapshot folder. Only stats are read. */
export function snapshotProblems(folder: string): string[] {
  if (!statOf(folder)?.isDirectory()) return [`the snapshot folder ${folder} does not exist`];
  const problems: string[] = [];
  const dump = statOf(join(folder, "db.sql.gz"));
  if (!dump) problems.push(`the snapshot has no db.sql.gz in ${folder}`);
  else if (!dump.isFile()) problems.push(`the snapshot's db.sql.gz in ${folder} is not a file`);
  else if (!dump.size) problems.push(`the snapshot's db.sql.gz in ${folder} is empty`);
  if (!statOf(join(folder, "files"))?.isDirectory()) problems.push(`the snapshot has no files/ folder in ${folder}`);
  return problems;
}

/** What is wrong with the page list's text, null when the file is missing, and the pages it names. */
export function pageProblems(text: string | null): { problems: string[]; pages: Page[] } {
  if (text === null) return { problems: [`${PAGE_LIST} is missing at the base commit`], pages: [] };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { problems: [`${PAGE_LIST} is not JSON`], pages: [] };
  }
  const list = (data as { pages?: unknown } | null)?.pages;
  if (!Array.isArray(list)) return { problems: [`${PAGE_LIST} has no "pages" list`], pages: [] };
  if (!list.length) return { problems: [`${PAGE_LIST} lists no pages`], pages: [] };
  const problems: string[] = [];
  const pages: Page[] = [];
  const seen = new Set<string>();
  list.forEach((entry: { name?: unknown; path?: unknown } | null, i) => {
    const { name, path } = entry ?? {};
    if (typeof name !== "string") return problems.push(`page ${i + 1} in ${PAGE_LIST} has no name`);
    if (typeof path !== "string" || !path.startsWith("/")) problems.push(`page "${name}" in ${PAGE_LIST} has no path starting with /`);
    if (!PAGE_NAME.test(name) || name.includes("..")) problems.push(`page name "${name}" in ${PAGE_LIST} is not safe as a file name`);
    else if (seen.has(name)) problems.push(`page name "${name}" in ${PAGE_LIST} is used more than once`);
    seen.add(name);
    if (typeof path === "string") pages.push({ name, path });
  });
  return { problems, pages };
}

/** Every check at once: the project's site settings, its snapshot folder and the page list's text. */
export function preflight(options: { project: Project; list: string | null; env?: NodeJS.ProcessEnv }): Preflight {
  const site = siteOf(options.project, options.env);
  const problems = site ? snapshotProblems(site.snapshot) : ["the project has no site settings"];
  const listed = pageProblems(options.list);
  problems.push(...listed.problems);
  return { passed: !problems.length, problems, snapshot: site?.snapshot ?? "", pages: problems.length ? [] : listed.pages };
}
