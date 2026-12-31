// The site-update step: applies WordPress core and plugin updates, or Drupal core, module and theme updates, on the run's
// copy of a site, runs the database upgrades, keeps only tracked paths, then checks again, on its own, what is still
// pending. Pure orchestration over a `run` function: the sandbox runs the commands. WordPress themes are never updated
// or counted; translations are never counted. Drupal sites must be managed by Composer.
import { posix } from "node:path";
import { compareFiles } from "./dependencies.ts";
import { redact } from "./rules.ts";

export type Run = (command: string) => Promise<{ exitCode: number; output: string }>;

export interface Updated { name: string; kind: Kind; from: string; to: string; via: "wp" | "composer" }
export interface Pending { name: string; kind: Kind; version: string; offered: string | null; reason: string }
export interface SiteUpdateResult {
  updated: Updated[];
  raised: { name: string; from: string; to: string }[];
  databaseUpgrades: { name: string; ok: boolean; output: string }[];
  failed: { name: string; output: string }[];
  pending: Pending[];
  availableNotApplied: { name: string; version: string; latest: string }[];
  /** Plugins whose update source is not wordpress.org and that report no update: could not be checked for updates. */
  unchecked: string[];
  skippedThemes: string[];
  /** A Composer command failed (install, update or a raised constraint): a repair step may try to fix it. */
  repairable?: boolean;
  /** The recheck's: what the repair agent says it changed, and the files changed since the update step. */
  repairs?: Repair[];
  repairFiles?: string[];
  /** Drupal: the exported configuration files the updates changed, added or removed; drift already in production is not kept. */
  configChanges?: string[];
}
export interface Repair { kind: "patch-rebased" | "patch-removed" | "constraint-changed"; name: string; from: string; to: string; why: string }
type Kind = "core" | "plugin" | "package" | "theme" | "module";
export type Cms = "wordpress" | "drupal";

const SCHEME = /\b([a-z][a-z0-9+.-]*:(?:\\?\/){2})/i.source;
/** Removes `user:password@` and query strings from every URL in a text that is kept; a key in a URL's path stays. */
export function cleanUrls(text: string): string {
  return text
    .replace(new RegExp(`${SCHEME}[^\\s/@"'<>\\\\]+@`, "gi"), "$1")
    .replace(new RegExp(`(${SCHEME}[^\\s"'<>)?]*)\\?[^\\s"'<>)]*`, "gi"), "$1");
}
const clean = (text: string) => cleanUrls(redact(text)).trim().slice(-4000);

/**
 * What WordPress offers, run with `wp eval`. A download URL can hold the site's license key, so only whether there is
 * one is printed. `checked`: wordpress.org, or the plugin's own updater, answered for it.
 */
export const STATE_PHP = `wp_version_check(); wp_update_plugins(); wp_update_themes();
require_once ABSPATH . 'wp-admin/includes/plugin.php';
global $wp_version; $core = array('version' => $wp_version, 'offer' => null, 'downloadable' => false);
$c = get_site_transient('update_core');
foreach ((isset($c->updates) ? $c->updates : array()) as $u) if (isset($u->response) && $u->response === 'upgrade') {
  $core['offer'] = $u->current; $core['downloadable'] = !empty($u->package) || !empty($u->packages->full); break;
}
$p = get_site_transient('update_plugins'); $plugins = array();
foreach (get_plugins() as $file => $data) {
  $r = isset($p->response[$file]) ? $p->response[$file] : null;
  $plugins[] = array('slug' => dirname($file) === '.' ? basename($file, '.php') : dirname($file), 'version' => $data['Version'],
    'offer' => $r ? $r->new_version : null, 'downloadable' => $r ? !empty($r->package) : false, 'checked' => $r !== null || isset($p->no_update[$file]));
}
$t = get_site_transient('update_themes'); $themes = array();
foreach ((isset($t->response) ? $t->response : array()) as $slug => $r) $themes[] = array('slug' => $slug, 'offer' => $r['new_version']);
echo json_encode(array('core' => $core, 'plugins' => $plugins, 'themes' => $themes));`;

interface Offer { version: string; offer: string | null; downloadable: boolean }
interface State { core: Offer; plugins: (Offer & { slug: string; checked: boolean })[]; themes: { slug: string; offer: string }[] }
interface LockPackage { name: string; version: string; type?: string }

const q = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
/** The JSON object in a command's output, which may have lines around it. */
function jsonIn<T>(output: string): T | null {
  const start = output.indexOf("{"), end = output.lastIndexOf("}");
  try { return start < 0 ? null : JSON.parse(output.slice(start, end + 1)) as T; } catch { return null; }
}

/** Which of the site's core and plugin folders a package in composer.lock installs. */
export function managedByComposer(composerJson: string | null, composerLock: string | null): { core: string[]; plugins: Map<string, string> } {
  const json = jsonIn<{ extra?: { "installer-paths"?: { [path: string]: string[] } } }>(composerJson ?? "") ?? {};
  const lock = jsonIn<{ packages?: LockPackage[] }>(composerLock ?? "") ?? {};
  const paths = Object.entries(json.extra?.["installer-paths"] ?? {});
  const core: string[] = [], plugins = new Map<string, string>();
  for (const pkg of lock.packages ?? []) {
    if (pkg.type === "wordpress-core") core.push(pkg.name);
    const [vendor, name] = pkg.name.split("/") as [string, string];
    const template = paths.find(([, names]) => names.includes(pkg.name))?.[0]
      ?? paths.find(([, names]) => pkg.type && names.includes(`type:${pkg.type}`))?.[0]
      ?? (pkg.type === "wordpress-plugin" ? "wp-content/plugins/{$name}/" : null);
    if (!template) continue;
    const folder = template.replaceAll("{$name}", name).replaceAll("{$vendor}", vendor).replace(/\/+$/, "");
    if (/(^|\/)plugins\/[^/]+$/.test(folder)) plugins.set(posix.basename(folder), pkg.name);
  }
  return { core, plugins };
}

const DRUPAL_KINDS: { [type: string]: Kind } = { "drupal-module": "module", "drupal-theme": "theme", "drupal-profile": "module" };
/** The Drupal packages in composer.lock Composer updates, by name: core (drupal/core*), modules, themes and profiles. */
export function drupalManaged(composerLock: string | null): Map<string, Kind> {
  const kinds = new Map<string, Kind>();
  for (const pkg of jsonIn<{ packages?: LockPackage[] }>(composerLock ?? "")?.packages ?? []) {
    const kind = pkg.type === "drupal-core" || pkg.name === "drupal/core" || pkg.name.startsWith("drupal/core-") ? "core" : DRUPAL_KINDS[pkg.type ?? ""];
    if (kind) kinds.set(pkg.name, kind);
  }
  return kinds;
}
const UNMANAGED = "this Drupal site is not managed by Composer (no composer.json, or no drupal/core in composer.lock); only Composer-managed Drupal sites are supported";

/** The commands a site step runs through, each logged with its cleaned output. */
function tools(run: Run, docroot: string, lines: string[]) {
  const exec = async (command: string, label = command) => {
    const done = await run(command);
    lines.push(`$ ${label} (exit ${done.exitCode})\n${clean(done.output)}`);
    return done;
  };
  const wp = (args: string, label = `wp ${args}`) => exec(`cd ${q(docroot)} && { [ -f wp-settings.php ] || cd wp; } && wp ${args}`, label);
  const drush = (args: string, label = `drush ${args}`) => exec(`cd ${q(docroot)} && drush ${args}`, label);
  const read = async (path: string) => { const r = await run(`cat -- ${q(path)}`); return r.exitCode === 0 ? r.output : null; };
  const state = async (): Promise<State> => {
    const { exitCode, output } = await wp(`eval ${q(STATE_PHP)}`, "wp eval <update state>");
    const parsed = exitCode === 0 ? jsonIn<State>(output) : null;
    if (!parsed) throw new Error(`could not read WordPress's update state: ${clean(output).slice(-1000)}`);
    return parsed;
  };
  const audit = async () => {
    const report = jsonIn<{ advisories?: { [name: string]: unknown[] } | unknown[] }>((await exec("composer audit --locked --format=json")).output);
    return Array.isArray(report?.advisories) ? [] : Object.keys(report?.advisories ?? {});
  };
  return { run, exec, wp, drush, read, state, audit };
}
export type SiteTools = ReturnType<typeof tools>;

/** Whether the site uses Composer, which of its packages Composer updates, and of what kind each is. */
async function composerOf(t: SiteTools, composer: boolean, cms: Cms = "wordpress") {
  const lock = composer ? await t.read("composer.lock") : null;
  if (cms === "drupal") {
    const kinds = drupalManaged(lock);
    if (!composer || !installed(lock).has("drupal/core")) throw new Error(UNMANAGED);
    const core = [...kinds].filter(([, kind]) => kind === "core").map(([name]) => name);
    return { cms, composer, lock, managed: { core, plugins: new Map<string, string>() }, kinds, packages: [...kinds.keys()] };
  }
  const managed = managedByComposer(composer ? await t.read("composer.json") : null, lock);
  const kinds = new Map<string, Kind>([...managed.core.map((n) => [n, "core"] as const), ...[...managed.plugins.values()].map((n) => [n, "plugin"] as const)]);
  return { cms, composer, lock, managed, kinds, packages: [...managed.core, ...managed.plugins.values()] };
}
export type SiteComposer = Awaited<ReturnType<typeof composerOf>>;

const installed = (lock: string | null) => new Map((jsonIn<{ packages?: LockPackage[] }>(lock ?? "")?.packages ?? []).map((p) => [p.name, p.version]));

/**
 * What is offered now, on its own: a fresh read of WordPress and Composer. `offered` is the reason given to an update
 * WordPress offers and can download. Themes and versions outside the constraints never count as pending.
 */
export async function pendingUpdates(t: SiteTools, site: SiteComposer, offered: string) {
  const { composer, managed, packages } = site;
  const pending: Pending[] = [], unchecked: string[] = [], availableNotApplied: SiteUpdateResult["availableNotApplied"] = [];
  const now = site.cms === "drupal" ? { core: { version: "", offer: null, downloadable: false }, plugins: [], themes: [] } : await t.state();
  const add = (name: string, kind: Kind, o: Offer) => o.offer && pending.push({
    name, kind, version: o.version, offered: o.offer, reason: o.downloadable ? offered : "cannot be downloaded",
  });
  if (!managed.core.length) add("wordpress", "core", now.core);
  for (const p of now.plugins) {
    if (managed.plugins.has(p.slug)) continue;
    add(p.slug, "plugin", p);
    if (!p.offer && !p.checked) unchecked.push(p.slug);
  }
  if (composer) {
    const versions = installed(await t.read("composer.lock"));
    const kindOf = (name: string) => kindIn(site, name);
    if (packages.length) {
      const { exitCode, output: dry } = await t.exec(`composer update ${packages.map(q).join(" ")} -W --dry-run --no-interaction`);
      if (exitCode !== 0) pending.push({ name: "composer", kind: "package", version: "", offered: null, reason: `does not resolve: ${clean(dry).slice(-500)}` });
      for (const [, name, from, to] of dry.matchAll(/(?:Upgrading|Updating) (\S+) \((\S+) => (\S+)\)/g)) {
        pending.push({ name: name!, kind: kindOf(name!), version: from!, offered: to!, reason: "update within constraints not applied" });
      }
    }
    for (const name of await t.audit()) {
      if (!pending.some((p) => p.name === name)) {
        pending.push({ name, kind: kindOf(name), version: versions.get(name) ?? "", offered: null, reason: "security fix needs a new major" });
      }
    }
    const outdated = jsonIn<{ installed?: { name: string; version: string; latest: string; "latest-status"?: string }[] }>(
      (await t.exec("composer outdated --direct --format=json")).output)?.installed ?? [];
    for (const o of outdated) {
      if (o["latest-status"] !== "up-to-date" && o.latest !== o.version && !pending.some((p) => p.name === o.name)) {
        availableNotApplied.push({ name: o.name, version: o.version, latest: o.latest });
      }
    }
  }
  if (site.cms === "drupal") {
    const { exitCode, output } = await t.drush("updatedb:status --format=json");
    const start = output.search(/[[{]/), end = Math.max(output.lastIndexOf("]"), output.lastIndexOf("}"));
    let rows: unknown = null;
    try { rows = start < 0 ? null : JSON.parse(output.slice(start, end + 1)); } catch { /* "[success] No database updates required" */ }
    if (exitCode !== 0 || (rows && typeof rows === "object" && Object.keys(rows).length)) {
      pending.push({ name: "database", kind: "core", version: "", offered: null, reason: "database update not run" });
    }
  }
  return { pending, unchecked, availableNotApplied, themes: now.themes.map((th) => th.slug) };
}

export interface SiteCheckResult {
  /** Whether `composer install` ran: the site has a composer.json. */
  installed: boolean;
  offered: Pending[];
  unchecked: string[];
  skippedThemes: string[];
  /** Nothing is offered: there is nothing to update. */
  nothing: boolean;
  /** Set for a Drupal site only. */
  cms?: "drupal";
}

/**
 * Installs the site's locked dependencies, which change no tracked file, then lists what is offered. A failed install,
 * or one that changes a tracked file, throws. The log is cleaned.
 */
export async function checkUpdates({ run, docroot, cms = "wordpress" }: { run: Run; docroot: string; cms?: Cms }): Promise<{ result: SiteCheckResult; log: string }> {
  const lines: string[] = [];
  const t = tools(run, docroot, lines);
  const composer = (await run("test -f composer.json")).exitCode === 0;
  if (cms === "drupal" && !composer) throw new Error(UNMANAGED);
  if (composer) {
    const done = await t.exec("composer install --no-interaction");
    if (done.exitCode !== 0) throw new Error(`the locked dependencies could not be installed: ${clean(done.output).slice(-1000)}`);
    const changed = (await t.run("git status --porcelain --untracked-files=no")).output.trim();
    if (changed) throw new Error(`the install changed tracked files: ${clean(changed).slice(-1000)}`);
  }
  const site = await composerOf(t, composer, cms);
  const { pending, unchecked, themes } = await pendingUpdates(t, site, "offered");
  const result: SiteCheckResult = { installed: site.composer, offered: pending, unchecked, skippedThemes: themes, nothing: !pending.length, ...(cms === "drupal" && { cms }) };
  return { result, log: cleanUrls(redact(lines.join("\n"))) };
}

/** Applies every update the rules allow and reports what changed and what is left. The log is cleaned. */
export async function applyUpdates({ run, docroot, cms = "wordpress" }: { run: Run; docroot: string; cms?: Cms }): Promise<{ result: SiteUpdateResult; log: string }> {
  const lines: string[] = [];
  const t = tools(run, docroot, lines);
  const { exec, wp, read } = t;
  const result: SiteUpdateResult = { updated: [], raised: [], databaseUpgrades: [], failed: [], pending: [], availableNotApplied: [], unchecked: [], skippedThemes: [], repairable: false };
  const attempt = async (name: string, done: Promise<{ exitCode: number; output: string }>, composer = false) => {
    const { exitCode, output } = await done;
    if (exitCode !== 0) result.failed.push({ name, output: clean(output) });
    if (exitCode !== 0 && composer) result.repairable = true;
    return exitCode === 0;
  };
  if (cms === "drupal") {
    await applyDrupal(t, docroot, result, attempt);
    return { result, log: cleanUrls(redact(lines.join("\n"))) };
  }

  const hasComposer = (await run("test -f composer.json")).exitCode === 0;
  if (hasComposer) await attempt("composer install", exec("composer install --no-interaction"), true);
  const site = await composerOf(t, hasComposer);
  const { composer, managed, packages, lock: lockBefore } = site;
  const isManaged = (slug: string) => managed.plugins.has(slug);

  const before = await t.state();
  result.skippedThemes = before.themes.map((th) => th.slug);
  if (!managed.core.length && before.core.offer && before.core.downloadable && await attempt("wordpress", wp("core update"))) {
    result.updated.push({ name: "wordpress", kind: "core", from: before.core.version, to: before.core.offer, via: "wp" });
  }
  for (const p of before.plugins) {
    if (isManaged(p.slug) || !p.offer || !p.downloadable) continue;
    if (await attempt(p.slug, wp(`plugin update ${q(p.slug)}`))) result.updated.push({ name: p.slug, kind: "plugin", from: p.version, to: p.offer, via: "wp" });
  }

  if (composer) {
    if (packages.length) await attempt("composer update", exec(`composer update ${packages.map(q).join(" ")} -W --no-interaction`), true);
    await raiseForSecurity(t, result, attempt);
    const lockAfter = await read("composer.lock");
    result.updated.push(...composerUpdates(site, lockBefore, lockAfter));
  }

  const db = await wp("core update-db");
  result.databaseUpgrades.push({ name: "wordpress", ok: db.exitCode === 0, output: clean(db.output) });
  // Translations are updated and kept in the tree, never counted.
  await wp("language core update");
  await wp("language plugin update --all");

  await keepTracked(t, docroot);

  // The pending check, on its own: a fresh read of WordPress and Composer.
  const left = await pendingUpdates(t, site, "still offered after the update");
  Object.assign(result, { pending: left.pending, unchecked: left.unchecked, availableNotApplied: left.availableNotApplied });
  return { result, log: cleanUrls(redact(lines.join("\n"))) };
}

type Attempt = (name: string, done: Promise<{ exitCode: number; output: string }>, composer?: boolean) => Promise<boolean>;

/** A security fix may raise a constraint, within the major version installed. */
async function raiseForSecurity(t: SiteTools, result: SiteUpdateResult, attempt: Attempt) {
  const versions = installed(await t.read("composer.lock"));
  for (const name of await t.audit()) {
    const from = versions.get(name)?.replace(/^v/, "");
    if (!from) continue;
    const all = jsonIn<{ versions?: string[] }>((await t.exec(`composer show ${q(name)} --all --format=json`)).output)?.versions ?? [];
    const to = all.map((v) => v.replace(/^v/, "")).filter((v) => /^\d+(\.\d+)*$/.test(v) && v.split(".")[0] === from.split(".")[0])
      .sort(compareVersions).at(-1);
    // drupal/core-recommended and the other drupal/core-* packages pin core, so they are raised with it.
    const follow = name === "drupal/core" ? [...versions].filter(([n, v]) => n.startsWith("drupal/core-") && v.replace(/^v/, "") === from).map(([n]) => n) : [];
    const args = [name, ...follow].map((n) => q(`${n}:^${to}`)).join(" ");
    if (to && compareVersions(to, from) > 0 && await attempt(name, t.exec(`composer require ${args} -W --no-interaction`), true)) {
      result.raised.push({ name, from, to });
    }
  }
}

const CONFIG_BEFORE = ".git/conveyor-config-before";
/** The site's config sync directory from the repository root, or null when it has none, it is missing or outside the repository. */
async function configDir(t: SiteTools): Promise<string | null> {
  const php = "echo realpath((string) \\Drupal\\Core\\Site\\Settings::get('config_sync_directory'));";
  const found = (await t.drush(`php:eval ${q(php)}`, "drush php:eval <config sync directory>")).output.trim().split("\n").at(-1) ?? "";
  if (!found.startsWith("/")) return null;
  const dir = posix.relative((await t.run("pwd")).output.trim(), found);
  return dir && !dir.startsWith("..") && (await t.run(`test -d ${q(dir)}`)).exitCode === 0 ? dir : null;
}
const hashes = (dir: string) => `find ${q(dir)} -type f -exec sha1sum {} + | sort`;
const hashMap = (text: string) => new Map(text.split("\n").map((l) => /^([0-9a-f]{40})\s+\*?(.+)$/.exec(l.trim())).filter((m) => m !== null).map((m) => [m[2]!, m[1]!]));

/**
 * Exports the configuration again and keeps only what the updates changed: a file the same as in the export set aside
 * before the update, or tracked and absent from both, goes back to the commit's (or goes, when untracked).
 */
async function filterConfig(t: SiteTools, dir: string | null): Promise<string[]> {
  const saved = await t.read(CONFIG_BEFORE);
  if (!dir || saved === null) return [];
  await t.drush("config:export -y");
  const before = hashMap(saved), after = hashMap((await t.run(hashes(dir))).output);
  const tracked = new Set((await t.run(`git ls-files -- ${q(dir)}`)).output.split("\n").filter(Boolean));
  const kept: string[] = [], reset: string[] = [], gone: string[] = [];
  for (const file of new Set([...before.keys(), ...after.keys(), ...tracked])) {
    const same = before.get(file) === after.get(file);
    if (same && tracked.has(file)) reset.push(file);
    else if (same) gone.push(file);
    else kept.push(file);
  }
  if (reset.length) await t.exec(`git checkout HEAD -- ${reset.map(q).join(" ")}`, `git checkout HEAD (${reset.length} configuration files)`);
  if (gone.length) await t.exec(`rm -f -- ${gone.map(q).join(" ")}`, `rm (${gone.length} configuration files)`);
  return kept.sort();
}

/** Drupal: Composer within constraints for core, modules and themes, the security raise, updatedb, the config export and a cache rebuild. */
async function applyDrupal(t: SiteTools, docroot: string, result: SiteUpdateResult, attempt: Attempt) {
  if ((await t.run("test -f composer.json")).exitCode !== 0) throw new Error(UNMANAGED);
  await attempt("composer install", t.exec("composer install --no-interaction"), true);
  const site = await composerOf(t, true, "drupal");
  const dir = await configDir(t);
  await t.run(`rm -f ${CONFIG_BEFORE}`);
  if (dir) {
    await t.drush("config:export -y");
    await t.run(`${hashes(dir)} > ${CONFIG_BEFORE}`);
  }
  await attempt("composer update", t.exec(`composer update ${site.packages.map(q).join(" ")} -W --no-interaction`), true);
  await raiseForSecurity(t, result, attempt);
  result.updated.push(...composerUpdates(site, site.lock, await t.read("composer.lock")));
  const db = await t.drush("updatedb -y");
  result.databaseUpgrades.push({ name: "drupal", ok: db.exitCode === 0, output: clean(db.output) });
  result.configChanges = await filterConfig(t, dir);
  await t.drush("cache:rebuild");
  await keepTracked(t, docroot);
  const left = await pendingUpdates(t, site, "still offered after the update");
  Object.assign(result, { pending: left.pending, availableNotApplied: left.availableNotApplied });
}

/** The Composer packages whose locked version changed, as updates. */
function composerUpdates(site: SiteComposer, before: string | null, after: string | null): Updated[] {
  return compareFiles("composer.lock", before, after).changed.map((c) => ({ name: c.name, kind: kindIn(site, c.name), from: c.from, to: c.to, via: "composer" }));
}
const kindIn = ({ kinds }: SiteComposer, name: string): Kind => kinds.get(name) ?? "package";

/** Only tracked paths: an untracked file outside every folder that holds a tracked file (the root and docroot aside) goes. */
async function keepTracked({ run, exec }: SiteTools, docroot: string) {
  const tracked = (await run("git ls-files -z")).output.split("\0").filter(Boolean);
  const folders = new Set(tracked.flatMap(ancestors));
  folders.delete(posix.normalize(docroot));
  const untracked = (await run("git status --porcelain -z --untracked-files=all")).output.split("\0")
    .filter((e) => e.startsWith("?? ")).map((e) => e.slice(3));
  const stray = untracked.filter((file) => !ancestors(file).some((d) => folders.has(d)));
  if (stray.length) await exec(`git clean -fq -- ${stray.map(q).join(" ")}`, `git clean (${stray.length} files)`);
}

export interface RecheckOptions {
  run: Run; docroot: string;
  /** The update step's result, its commit (`before`) and the run's base commit. */
  earlier: SiteUpdateResult; base: string; before: string;
  repairs: Repair[];
  cms?: Cms;
}

/**
 * After the repair agent: installs again, reruns the database upgrades and the pending check, and recomputes what was
 * updated from the base commit's lock. A repair that broke a rule (a package removed or downgraded, a new major, a theme
 * or a plugin outside Composer edited) leaves that item pending. The log is cleaned.
 */
export async function recheckUpdates({ run, docroot, earlier, base, before, repairs, cms = "wordpress" }: RecheckOptions): Promise<{ result: SiteUpdateResult; log: string }> {
  const lines: string[] = [];
  const t = tools(run, docroot, lines);
  const pending: Pending[] = [];
  const blocked = (name: string, kind: Kind, reason: string) => pending.push({ name, kind, version: "", offered: null, reason });
  // Composer's failures were what the repair was for; WordPress's stand.
  const failed = earlier.failed.filter((f) => !f.name.startsWith("composer") && !f.name.includes("/"));
  const hasComposer = (await run("test -f composer.json")).exitCode === 0;
  if (hasComposer) {
    const done = await t.exec("composer install --no-interaction");
    if (done.exitCode !== 0) {
      failed.push({ name: "composer install", output: clean(done.output) });
      blocked("composer install", "package", `still fails to apply: ${clean(done.output).slice(-500)}`);
    }
  }
  const site = await composerOf(t, hasComposer, cms);
  const drupal = cms === "drupal";
  const db = drupal ? await t.drush("updatedb -y") : await t.wp("core update-db");
  const configChanges = drupal ? await filterConfig(t, await configDir(t)) : undefined;
  if (drupal) await t.drush("cache:rebuild");
  await keepTracked(t, docroot);
  const left = await pendingUpdates(t, site, "still offered after the update");

  const lockAt = async (ref: string) => { const r = await run(`git show ${q(`${ref}:composer.lock`)}`); return r.exitCode === 0 ? r.output : null; };
  const baseLock = await lockAt(base);
  const updated = [...earlier.updated.filter((u) => u.via === "wp"), ...composerUpdates(site, baseLock, site.lock)];
  const since = compareFiles("composer.lock", await lockAt(before), site.lock);
  const v = (version: string | undefined) => version?.replace(/^v/, "") ?? "";
  for (const r of since.removed) blocked(r.name, kindIn(site, r.name), "the repair removed it, which it may not");
  for (const c of since.changed) {
    const was = v(installed(baseLock).get(c.name));
    if (compareVersions(v(c.to), v(c.from)) < 0) blocked(c.name, kindIn(site, c.name), "the repair downgraded it, which it may not");
    else if (was && was.split(".")[0] !== v(c.to).split(".")[0]) blocked(c.name, kindIn(site, c.name), "the repair moved it to a new major, which it may not");
  }
  const repairFiles = (await run(`git diff --name-only ${q(before)}`)).output.split("\n").filter(Boolean);
  const inRoot = (folder: string) => docroot === "." ? `${folder}/` : `${posix.normalize(docroot)}/${folder}/`;
  for (const file of drupal ? repairFiles : []) {
    const folder = ["core", "modules", "themes", "profiles"].find((f) => file.startsWith(inRoot(f)));
    if (folder) blocked(file, folder === "core" ? "core" : folder === "themes" ? "theme" : "module", "the repair edited Drupal code by hand, which it may not");
  }
  for (const file of drupal ? [] : repairFiles) {
    const plugin = /(?:^|\/)plugins\/([^/]+)\//.exec(file)?.[1];
    if (/(?:^|\/)themes\//.test(file)) blocked(file, "theme", "the repair changed a theme, which it may not");
    else if (plugin && !site.managed.plugins.has(plugin)) blocked(file, "plugin", "the repair edited plugin code by hand, which it may not");
  }
  const result: SiteUpdateResult = {
    updated, raised: earlier.raised, databaseUpgrades: [{ name: cms, ok: db.exitCode === 0, output: clean(db.output) }], failed,
    pending: [...pending, ...left.pending], availableNotApplied: left.availableNotApplied, unchecked: left.unchecked,
    skippedThemes: earlier.skippedThemes, repairable: false, repairs, repairFiles, ...(configChanges && { configChanges }),
  };
  return { result, log: cleanUrls(redact(lines.join("\n"))) };
}

/** The folders a path lies in, deepest first, without the repository root. */
function ancestors(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, parts.length - i).join("/"));
}

function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}
