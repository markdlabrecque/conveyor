// `convey service`: Conveyor as a systemd user unit. Nothing here needs administrator
// rights: the unit lives under the user's own configuration, and its credentials are
// encrypted with systemd-creds --user, read from the unit's credentials directory.
import { execFile, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DEFAULT_CONCURRENCY, factoryHolder, namedFolder, SqliteJournal } from "@conveyor/kernel";
import { promisify } from "node:util";
import { confirmFill, discardUnconfirmed, isConfirmed, localFactory, namedFactory, readsPlainFolders, usesLocalFactory } from "./local-factory.ts";
import { removeSkill } from "./skill.ts";

const run = promisify(execFile);

/** The secrets a service can be given, each as a credential file of this name. */
export const CREDENTIALS = {
  "github-token": "CONVEYOR_GITHUB_TOKEN",
  "github-app-id": "CONVEYOR_GITHUB_APP_ID",
  "github-app-key": "CONVEYOR_GITHUB_APP_KEY",
  "gitlab-token": "CONVEYOR_GITLAB_TOKEN",
  "mcp-token": "CONVEYOR_MCP_TOKEN",
  "claude-oauth-token": "CLAUDE_CODE_OAUTH_TOKEN",
  "anthropic-api-key": "ANTHROPIC_API_KEY",
} as const;
export type CredentialName = keyof typeof CREDENTIALS;

export const isCredential = (name: string): name is CredentialName => Object.hasOwn(CREDENTIALS, name);

const config = () => process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
export const unitDirectory = () => join(config(), "systemd", "user");
/** Where a service keeps its journal, mirrors, cache and versions: outside every checkout. */
export const dataDirectory = (name: string) => join(namedFolder(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")), name);
export const credentialsDirectory = (name: string) => join(namedFolder(config()), name, "credentials");

/** The name a command without --name means: an installed service keeps being found after the product's rename. */
export const defaultName = (): string => (!isInstalled("conveyor") && isInstalled("foundry") ? "foundry" : "conveyor");

/** A service name is one word of letters, digits and dashes, so it is safe in a file name and in systemctl. */
export function serviceName(name: string): string {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw new Error(`--name takes lowercase letters, digits and dashes, not "${name}"`);
  // The bench keeps its results in the folder a service of this name would use.
  if (name === "bench") throw new Error(`--name bench is kept for the bench's results in ${dataDirectory("bench")}; choose another name`);
  return name;
}

/** One word of a unit's command line, quoted as systemd reads it. */
export function word(text: string): string {
  if (/[\u0000-\u001f]/.test(text)) throw new Error("a service setting cannot hold a line break or control character");
  const escaped = text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", () => "%%").replaceAll("$", () => "$$");
  return /^[\w@%:./=+-]+$/.test(text) ? escaped : `"${escaped}"`;
}

export interface UnitOptions {
  name: string;
  node: string;
  cli: string;
  factory: string;
  data: string;
  executor: "docker" | "local";
  /** Credentials present, by name, with the encrypted file of each. */
  credentials: { [name: string]: string };
  /** Seconds a step may finish after a stop was asked, before it is checkpointed and left. */
  stopSeconds: number;
  path: string;
  /** One more host name the web page answers to. */
  allowHost?: string | null;
  /** More arguments of serve, such as the retention ages. */
  extra?: string[];
}

/** Node's `rm -rf` of the one folder it is given. */
const REMOVE_FOLDER = "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })";

/** The unit's text. It names credential files, never a value. */
export function unitText(o: UnitOptions): string {
  const exec = [o.node, o.cli, "serve", "--factory", o.factory, "--data", o.data, "--executor", o.executor, "--stop-seconds", String(o.stopSeconds), ...(o.extra ?? [])];
  return [
    "[Unit]",
    `Description=Conveyor (${o.name}): takes labelled tickets to merge requests`,
    "StartLimitIntervalSec=600",
    "StartLimitBurst=10",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${exec.map(word).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=5",
    // The service stops itself within the limit; systemd waits a little longer before it kills.
    `TimeoutStopSec=${o.stopSeconds + 30}`,
    "KillMode=mixed",
    // A unit stopped while systemd still decrypts its credentials leaves their folder behind, and every later start then fails with "File exists".
    // The service's own Node removes it: not every computer has /usr/bin/rm (NixOS does not), and the unit's PATH is a person's to edit.
    `ExecStopPost=-${word(o.node)} -e ${word(REMOVE_FOLDER)} %t/systemd/temporary-credentials/%n`,
    `Environment=${word(`PATH=${o.path}`)}`,
    // In the environment and not an argument: a version from before this setting ignores it, so going back to one still works.
    ...(o.allowHost ? [`Environment=${word(`CONVEYOR_ALLOW_HOST=${o.allowHost}`)}`] : []),
    ...Object.entries(o.credentials).map(([name, file]) => `LoadCredentialEncrypted=${name}:${word(file)}`),
    "NoNewPrivileges=yes",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

const systemctl = (...args: string[]) => run("systemctl", ["--user", ...args]);

async function tryRun(command: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    return { ok: true, out: (await run(command, args)).stdout };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message: string };
    return { ok: false, out: `${e.stderr ?? ""}${e.stdout ?? ""}`.trim() || e.message };
  }
}

/** The encrypted credential files in a folder, by credential name. */
export function presentCredentials(dir: string): { [name: string]: string } {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir).flatMap((file) => {
    const name = file.replace(/\.cred$/, "");
    return file.endsWith(".cred") && isCredential(name) ? [[name, join(dir, file)]] : [];
  }));
}

export interface ServiceFlags {
  name: string;
  /** A factory outside the copy of Conveyor, when one was named; otherwise the copy's own factory/ is used. */
  factory?: string;
  data: string;
  executor: "docker" | "local";
  credentials: string;
  stopSeconds: number;
  start: boolean;
  retention: string[];
  /** The port serve listens on; serve's own default when absent, a free one at each start when 0. */
  port?: number;
  /** One more host name the web page answers to; null takes it away, and absent keeps what was set. */
  allowHost?: string | null;
  /** Runs at once; absent keeps what was set. */
  concurrency?: number;
}

/** What the data folder remembers about the installed versions. */
export interface State {
  /** The checkout the versions are copied from. */
  source: string;
  factory: string | null;
  /** Full commit ids: the one the unit runs, and the one before it (the rollback target). */
  current: string;
  previous: string | null;
  /** The extra host name of the web page, kept by every command that writes the unit. */
  allowHost?: string;
  /** Runs at once, when it was set, kept by every command that writes the unit. */
  concurrency?: number;
}

const statePath = (data: string) => join(data, "service.json");
export const versionDirectory = (data: string, commit: string) => join(data, "versions", commit.slice(0, 12));

export function readState(data: string): State | null {
  try {
    return JSON.parse(readFileSync(statePath(data), "utf8")) as State;
  } catch {
    return null;
  }
}

/** Whether a service of this name is installed with its data in the default folder. Uninstall keeps the data and removes the unit. */
export const isInstalled = (name: string): boolean =>
  existsSync(join(unitDirectory(), `${name}.service`)) && readState(dataDirectory(name)) !== null;

function writeState(data: string, state: State): void {
  mkdirSync(data, { recursive: true });
  writeFileSync(statePath(data), `${JSON.stringify(state, null, 2)}\n`);
}

/** The settings a command leaves in the state: each one it was given, or else the one that was there. */
const settingsOf = (flags: ServiceFlags, kept: State | null): Pick<State, "allowHost" | "concurrency"> => {
  const allowHost = flags.allowHost === undefined ? kept?.allowHost : flags.allowHost;
  const concurrency = flags.concurrency ?? kept?.concurrency;
  return { ...(allowHost && { allowHost }), ...(concurrency !== undefined && { concurrency }) };
};

/** The state without its settings, for settingsOf to put back. */
const versionsOf = ({ allowHost: _, concurrency: __, ...rest }: State) => rest;

const PATH_LINE = /^Environment="?PATH=.*$/m;

/** The PATH of a new unit: Node's own folder, then the user manager's PATH. Never the calling shell's, whose folders may be temporary. */
async function servicePath(): Promise<string> {
  const shown = await tryRun("systemctl", ["--user", "show-environment", "--output=json"]);
  let manager: string | undefined;
  try {
    if (shown.ok) manager = (JSON.parse(shown.out) as { PATH?: string }).PATH;
  } catch {
    // An older systemd prints no JSON here.
  }
  return [...new Set([dirname(process.execPath), ...(manager || "/usr/local/bin:/usr/bin:/bin").split(":")])].join(":");
}

/**
 * The program file a version holds. A rollback or upgrade crosses the product's rename, so the unit
 * names what is in that copy and not what this one calls itself.
 */
const programOf = (copy: string): string =>
  ["conveyor.ts", "convey.ts"].map((file) => join(copy, "packages", "cli", "src", file)).find(existsSync)
    ?? join(copy, "packages", "cli", "src", "foundry.ts");

/** The `convey` command on a person's own PATH: a small file that runs the copy the service runs. */
export const commandFile = () => join(homedir(), ".local", "bin", "convey");
const COMMAND_MARK = "# Written by convey service install: runs the copy the service runs.";
const shellWord = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The command's text when an install wrote it, else null: a file of that name that someone else put there is left alone. */
function ownCommand(): string | null {
  try {
    const text = readFileSync(commandFile(), "utf8");
    return text.includes(COMMAND_MARK) ? text : null;
  } catch {
    return null;
  }
}

/** Points `convey` at a version's program file, and says where it is, or why it was not written. */
function writeCommand(cli: string): string {
  const file = commandFile();
  if (existsSync(file) && ownCommand() === null) return `command: ${file} is not from an install, so it is left as it is`;
  // A service is stopped while this runs: a shortcut that cannot be written must not leave it that way.
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.new`, ["#!/bin/sh", COMMAND_MARK, `exec ${shellWord(process.execPath)} ${shellWord(cli)} "$@"`, ""].join("\n"), { mode: 0o755 });
    renameSync(`${file}.new`, file);
  } catch (error) {
    return `command: ${file} could not be written (${(error as Error).message})`;
  }
  return `command: ${file}`;
}

/** Writes the unit. A unit that is there keeps its PATH line as it is, also one a person edited. */
async function writeUnit(flags: ServiceFlags, state: State): Promise<{ unit: string; command: string | null }> {
  const file = join(unitDirectory(), `${flags.name}.service`);
  const copy = versionDirectory(flags.data, state.current);
  const kept = existsSync(file) ? PATH_LINE.exec(readFileSync(file, "utf8"))?.[0] : undefined;
  const text = unitText({
    name: flags.name, node: process.execPath, cli: programOf(copy),
    factory: state.factory ?? copy, data: flags.data, executor: flags.executor, credentials: presentCredentials(flags.credentials),
    stopSeconds: flags.stopSeconds, allowHost: state.allowHost ?? null, extra: [...flags.retention, ...(state.concurrency !== undefined ? ["--concurrency", String(state.concurrency)] : []), ...(flags.port !== undefined ? ["--port", String(flags.port)] : []), "--credentials", flags.credentials], path: kept ? "" : await servicePath(),
  });
  mkdirSync(unitDirectory(), { recursive: true });
  writeFileSync(file, kept ? text.replace(PATH_LINE, () => kept) : text);
  // One command on the PATH: the service a command without --name means owns it, and a second one does not take it.
  return { unit: file, command: flags.name === defaultName() ? writeCommand(programOf(copy)) : null };
}

/** The folder of the nearest git worktree around `dir`, or null. `dir` need not exist yet. */
export async function worktreeAround(dir: string): Promise<string | null> {
  let at = resolve(dir);
  while (!existsSync(at)) at = dirname(at);
  const found = await tryRun("git", ["-C", at, "rev-parse", "--show-toplevel"]);
  return found.ok ? found.out.trim() : null;
}

const gitIn = async (dir: string, ...args: string[]) => (await run("git", ["-C", dir, ...args])).stdout.trim();

/**
 * Where the versions are copied from. A task's linked worktree is removed when the task ends, so it is never the source:
 * the main checkout it belongs to is, and the worktree only names the commit to build.
 */
export async function sourceOf(dir: string): Promise<{ checkout: string; worktree: string | null }> {
  const [gitDir, common] = (await gitIn(dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir")).split("\n");
  if (!gitDir || !common || resolve(gitDir) === resolve(common)) return { checkout: (await gitIn(dir, "rev-parse", "--show-toplevel").catch(() => dir)) || dir, worktree: null };
  return { checkout: basename(common) === ".git" ? dirname(common) : common, worktree: await gitIn(dir, "rev-parse", "--show-toplevel") };
}

/** The ref a main checkout is compared with and upgraded to: its main branch, else what it has checked out. */
async function mainRef(checkout: string): Promise<string> {
  return (await gitIn(checkout, "rev-parse", "--verify", "--quiet", "refs/heads/main").then(() => "refs/heads/main", () => "HEAD"));
}

/**
 * The factory a new copy is validated against: the one it will read once it runs. A named one; else, for a version that
 * keeps its factory in the data folder, that folder, or what its first start fills it from (the running copy, or the new
 * copy itself on a fresh install); else the copy's own.
 */
export function validationTarget(data: string, copy: string, factory: string | null, running: string | null): string {
  if (factory) return factory;
  if (!usesLocalFactory(copy)) return copy;
  if (isConfirmed(localFactory(data))) return localFactory(data);
  return running && existsSync(running) ? running : copy;
}

/** Runs a copy's own `validate` against a factory. */
const validateWith = (copy: string, factory: string) => tryRun(process.execPath, [programOf(copy), "validate", "--factory", factory]);

/** A copy of Conveyor at `commit`, with its packages, in the data folder; refused when its definitions do not validate. */
async function prepareVersion(source: string, commit: string, data: string, factory: string | null, running: string | null, log: (line: string) => void): Promise<string> {
  const dir = versionDirectory(data, commit);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  try {
    log(`copying ${commit.slice(0, 12)} from ${source}`);
    await run("git", ["clone", "--quiet", "--no-hardlinks", "--no-checkout", source, dir]);
    // A commit of a worktree that no branch holds is in the shared object store but not in what a clone takes.
    if (!(await gitIn(dir, "cat-file", "-e", `${commit}^{commit}`).then(() => true, () => false))) {
      await run("git", ["-C", dir, "fetch", "--quiet", "--no-tags", source, commit], { env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "uploadpack.allowAnySHA1InWant", GIT_CONFIG_VALUE_0: "true" } });
    }
    await gitIn(dir, "checkout", "--quiet", "--detach", commit);
    await gitIn(dir, "remote", "remove", "origin");
    log("installing its packages");
    await run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: dir, maxBuffer: 1 << 24 });
    const target = validationTarget(data, dir, factory, running);
    log(`validating its definitions${target === dir ? "" : ` in ${target}`}`);
    const checked = await validateWith(dir, target);
    if (!checked.ok) throw new Error(`the definitions of ${commit.slice(0, 12)} do not validate${target === dir ? "" : ` in ${target}`}:\n${checked.out}`);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

export async function resolveCommit(source: string, ref: string): Promise<string> {
  return gitIn(source, "rev-parse", "--verify", `${ref}^{commit}`).catch(() => {
    throw new Error(`${ref} is not a commit of ${source}`);
  });
}

async function unitProperty(name: string, property: string): Promise<string> {
  return (await systemctl("show", `${name}.service`, `--property=${property}`, "--value")).stdout.trim();
}

/** True once the unit's process holds the factory's lock, and has neither restarted nor stopped for `settleMs`. */
async function healthy(name: string, factory: string, timeoutMs: number, settleMs: number): Promise<{ ok: boolean; why: string }> {
  const end = Date.now() + timeoutMs;
  let steadySince = 0;
  let pid = "";
  while (Date.now() < end) {
    const [active, main, restarts] = await Promise.all([unitProperty(name, "ActiveState"), unitProperty(name, "MainPID"), unitProperty(name, "NRestarts")]);
    if (active !== "active" || Number(restarts) > 0) return { ok: false, why: `the service is ${active}${Number(restarts) > 0 ? ` after ${restarts} restart(s)` : ""}` };
    const holder = active === "active" && Number(main) > 0 ? factoryHolder(factory) : null;
    if (holder && String(holder.pid) === main) {
      if (pid !== main) {
        pid = main;
        steadySince = Date.now();
      }
      if (Date.now() - steadySince >= settleMs) return { ok: true, why: `pid ${main} serves` };
    } else {
      pid = "";
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ok: false, why: "the service did not take the factory's lock in time" };
}

async function backupJournal(data: string, why: string): Promise<string | null> {
  const journal = join(data, "journal.sqlite");
  if (!existsSync(journal)) return null;
  const copy = join(data, "backups", `journal-${why}-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);
  const store = new SqliteJournal(journal);
  try {
    await store.backup(copy);
  } finally {
    await store.close();
  }
  return copy;
}

/** Moves a checkout's .conveyor to the data folder, which must hold no journal yet. */
export function moveExisting(from: string, data: string): string {
  if (!existsSync(from)) throw new Error(`there is no ${from} to move`);
  if (existsSync(join(data, "journal.sqlite"))) throw new Error(`${data} already holds a journal: it is not replaced by ${from}`);
  if (existsSync(data) && readdirSync(data).length) throw new Error(`${data} is not empty: ${from} is not moved over it`);
  rmSync(data, { recursive: true, force: true });
  mkdirSync(dirname(data), { recursive: true });
  try {
    renameSync(from, data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(from, data, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
  return `moved ${from} to ${data}`;
}

export interface InstallOptions { source: string; commit?: string; force: boolean; moveExisting: boolean }

/** Stops the unit (a step under way finishes within the stop limit or is left at its checkpoint), runs `target`, and returns to `before` when it does not start. */
async function switchTo(flags: ServiceFlags, state: State, target: State, log: (line: string) => void): Promise<{ ok: boolean; lines: string[] }> {
  const unit = `${flags.name}.service`;
  const lines: string[] = [];
  if ((await unitProperty(flags.name, "ActiveState")) !== "inactive") {
    log("stopping the service: steps under way finish or stop at their checkpoint");
    await tryRun("systemctl", ["--user", "stop", unit]);
  }
  const backup = await backupJournal(flags.data, "before-switch");
  if (backup) lines.push(`journal backed up: ${backup}`);
  // What became of the `convey` file for the version started last: unsaid, a command left on an older copy goes unseen.
  let command: string | null = null;
  const local = localFactory(flags.data);
  const start = async (to: State) => {
    writeState(flags.data, to);
    command = (await writeUnit(flags, to)).command;
    await systemctl("daemon-reload");
    await tryRun("systemctl", ["--user", "reset-failed", unit]);
    await systemctl("restart", unit);
    const health = await healthy(flags.name, to.factory ?? versionDirectory(flags.data, to.current), 45_000, 3_000);
    // A first fill of the local folder that started well is kept from now on.
    if (health.ok && !to.factory && usesLocalFactory(versionDirectory(flags.data, to.current))) confirmFill(local);
    return health;
  };
  log(`starting ${target.current.slice(0, 12)}`);
  const result = await start(target);
  const said = () => (command ? [command] : []);
  if (result.ok) return { ok: true, lines: [...lines, `now running ${target.current.slice(0, 12)}: ${result.why}`, ...said()] };
  lines.push(`${target.current.slice(0, 12)} did not start: ${result.why}`);
  await tryRun("systemctl", ["--user", "stop", unit]);
  // A first fill made by the version that did not start goes, so the next try fills it again; before going back, so a
  // version that reads the folder itself never runs on a fill taken away under it.
  discardUnconfirmed(local);
  log(`going back to ${state.current.slice(0, 12)}`);
  const back = await start(state);
  lines.push(back.ok ? `went back to ${state.current.slice(0, 12)}: ${back.why}` : `the previous version did not start either: ${back.why}. The journal copy above is the way back for the data`);
  return { ok: false, lines: [...lines, ...said()] };
}

/** Keeps the current and the previous version, and removes the others. */
function prune(data: string, state: State): void {
  const keep = new Set([state.current, state.previous].filter(Boolean).map((c) => versionDirectory(data, c!)));
  const root = join(data, "versions");
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root)) if (!keep.has(join(root, entry))) rmSync(join(root, entry), { recursive: true, force: true });
}

/**
 * The checkout a named source stands for. `convey` runs from an installed copy, which an install or upgrade
 * removes and makes anew, so a copy stands for what its own service was installed from. Told by the folder
 * itself: it may be another service's copy, or reached through a link.
 */
function sourceBehind(named: string): string {
  const versions = dirname(existsSync(named) ? realpathSync(named) : resolve(named));
  return (basename(versions) === "versions" ? readState(dirname(versions))?.source : undefined) ?? named;
}

export async function install(flags: ServiceFlags, options: InstallOptions, log: (line: string) => void = () => {}): Promise<string[]> {
  const out: string[] = [];
  const source = sourceBehind(options.source);
  const around = await worktreeAround(flags.data);
  if (around && !options.force) {
    throw new Error(`${flags.data} is inside the git worktree ${around}: the service's journal would be lost with it. Choose a folder outside (--data), or --force`);
  }
  if (options.moveExisting) out.push(moveExisting(namedFolder(flags.factory ?? source, "."), flags.data));
  const from = await sourceOf(source);
  const commit = from.worktree ? await resolveCommit(from.worktree, options.commit ?? "HEAD") : await resolveCommit(from.checkout, options.commit ?? await mainRef(from.checkout));
  const earlier = readState(flags.data);
  // Without --factory, a factory named at an earlier install is kept; a version copy or the local folder is none.
  const factory = flags.factory ? namedFactory(flags.data, flags.factory) : namedFactory(flags.data, earlier?.factory);
  await prepareVersion(from.checkout, commit, flags.data, factory, earlier ? versionDirectory(flags.data, earlier.current) : null, log);
  const state: State = { source: from.checkout, factory, current: commit, previous: earlier && earlier.current !== commit ? earlier.current : earlier?.previous ?? null,
    // Uninstall keeps the data folder; a service installed afresh does not take the old settings with it.
    ...settingsOf(flags, existsSync(join(unitDirectory(), `${flags.name}.service`)) ? earlier : null) };
  writeState(flags.data, state);
  const written = await writeUnit(flags, state);
  await systemctl("daemon-reload");
  await systemctl("enable", `${flags.name}.service`);
  prune(flags.data, state);
  out.push(`unit: ${written.unit}`, ...(written.command ? [written.command] : []), `data: ${flags.data}`, `running copy: ${versionDirectory(flags.data, commit)} (${commit.slice(0, 12)})`,
    `credentials: ${Object.keys(presentCredentials(flags.credentials)).join(", ") || "none yet (convey service credential <name>)"}`);
  if (state.allowHost) out.push(`the web page also answers to: https://${state.allowHost}`);
  if (flags.start) await systemctl("restart", `${flags.name}.service`);
  if (!(await lingering())) out.push("lingering is off, so the service starts at your login, not at boot: run `loginctl enable-linger` once to start it at boot");
  return out;
}

export async function upgrade(flags: ServiceFlags, to: string | undefined, source: string | undefined, log: (line: string) => void): Promise<{ ok: boolean; lines: string[] }> {
  const state = readState(flags.data);
  if (!state) throw new Error(`${flags.name} is not installed here (no ${statePath(flags.data)})`);
  const named = source ? sourceBehind(source) : state.source;
  if (!existsSync(named)) throw new Error(`the folder the service was installed from, ${named}, is gone (a task's worktree is removed when it ends): name a checkout of Conveyor with convey service upgrade --source <checkout>`);
  const found = await sourceOf(named).catch(() => { throw new Error(`${named} is not a git checkout: name a checkout of Conveyor with convey service upgrade --source <checkout>`); });
  const commit = found.worktree && !to ? await resolveCommit(found.worktree, "HEAD") : await resolveCommit(found.checkout, to ?? (source ? "HEAD" : await mainRef(found.checkout)));
  const settings = settingsOf(flags, state);
  if (commit === state.current) {
    if (settings.allowHost === state.allowHost && settings.concurrency === state.concurrency) return { ok: true, lines: [`already running ${commit.slice(0, 12)}`] };
    return switchTo(flags, state, { ...versionsOf(state), ...settings }, log);
  }
  const factory = namedFactory(flags.data, state.factory);
  await prepareVersion(found.checkout, commit, flags.data, factory, versionDirectory(flags.data, state.current), log);
  const target: State = { source: found.checkout, factory, current: commit, previous: state.current, ...settings };
  const result = await switchTo(flags, state, target, log);
  prune(flags.data, result.ok ? target : state);
  return result;
}

export async function rollback(flags: ServiceFlags, log: (line: string) => void): Promise<{ ok: boolean; lines: string[] }> {
  const state = readState(flags.data);
  if (!state) throw new Error(`${flags.name} is not installed here (no ${statePath(flags.data)})`);
  if (!state.previous || !existsSync(versionDirectory(flags.data, state.previous))) throw new Error("there is no previous version kept to go back to");
  // The local folder is never changed here. A version that can read it is checked against it first; one that keeps
  // its factory there finds it itself, one that only reads plain folders is pointed at it, and an older one runs its own copy.
  const copy = versionDirectory(flags.data, state.previous);
  const local = localFactory(flags.data);
  let factory = state.factory;
  if (!namedFactory(flags.data, state.factory)) {
    const reads = usesLocalFactory(copy) || readsPlainFolders(copy);
    if (reads && existsSync(local)) {
      const checked = await validateWith(copy, local);
      if (!checked.ok) throw new Error(`${state.previous.slice(0, 12)} cannot load ${local}, so the service is not rolled back to it:\n${checked.out}`);
    }
    factory = reads && !usesLocalFactory(copy) && existsSync(local) ? local : null;
  }
  const target: State = { ...versionsOf(state), factory, current: state.previous, previous: state.current, ...settingsOf(flags, state) };
  return switchTo(flags, state, target, log);
}

/** Lines for `convey status`: the commit that runs and whether the source has a newer one. */
export async function versionLines(data: string): Promise<string[]> {
  const state = readState(data);
  if (!state) return [];
  const where = state.factory ?? versionDirectory(data, state.current);
  const holder = existsSync(where) ? factoryHolder(where) : null;
  const running = holder ? state.current : null;
  const lines = [running ? `commit: ${running.slice(0, 12)}` : `commit: ${state.current.slice(0, 12)} installed, not running`];
  const copy = versionDirectory(data, state.current);
  lines.push(`factory: ${state.factory ?? (usesLocalFactory(copy) ? localFactory(data) : copy)}`);
  if (state.previous) lines.push(`previous: ${state.previous.slice(0, 12)} (convey service rollback)`);
  if (state.allowHost) lines.push(`web page also at: https://${state.allowHost}`);
  lines.push(`runs at once: ${state.concurrency ?? `${DEFAULT_CONCURRENCY} (default)`}`);
  if (!existsSync(state.source)) return [...lines, `source: ${state.source} is gone; convey service upgrade --source <checkout> names another`];
  const checkout = (await sourceOf(state.source).catch(() => null))?.checkout;
  const head = checkout ? await gitIn(checkout, "rev-parse", await mainRef(checkout)).catch(() => null) : null;
  if (!head) return [...lines, `source: ${state.source} is not a git checkout any more`];
  if (head === state.current) return [...lines, "source: no newer commit"];
  const ahead = await gitIn(checkout!, "rev-list", "--count", `${state.current}..${head}`).catch(() => "0");
  return [...lines, Number(ahead) > 0 ? `source: ${ahead} newer commit(s), at ${head.slice(0, 12)}; convey service upgrade` : `source: at ${head.slice(0, 12)}, which does not build on the running commit`];
}

export async function uninstall(name: string, credentials: string, purge: boolean, data: string = dataDirectory(name)): Promise<string[]> {
  const unit = `${name}.service`;
  // The service a command without --name means owns the skill, as it owns `convey`; asked before its unit goes.
  const owner = name === defaultName();
  await tryRun("systemctl", ["--user", "disable", "--now", unit]);
  rmSync(join(unitDirectory(), unit), { force: true });
  await systemctl("daemon-reload");
  await tryRun("systemctl", ["--user", "reset-failed", unit]);
  if (purge) rmSync(credentials, { recursive: true, force: true });
  // Only the command that runs this service's own copy goes with it.
  const command = ownCommand()?.includes(join(data, "versions") + sep) ? commandFile() : null;
  let said: string | null = null;
  if (command) {
    try {
      rmSync(command, { force: true });
      said = `removed ${command}`;
    } catch (error) {
      said = `command: ${command} could not be removed (${(error as Error).message})`;
    }
  }
  const skill = owner ? removeSkill() : null;
  return [`removed ${unit}`, ...(said ? [said] : []), ...(skill ? [skill] : []), purge ? "removed its credentials" : `kept its credentials in ${credentials} (--purge-credentials removes them)`];
}

async function lingering(): Promise<boolean> {
  const { ok, out } = await tryRun("loginctl", ["show-user", String(process.getuid?.() ?? ""), "--property=Linger", "--value"]);
  return ok && out.trim() === "yes";
}

export async function status(name: string, credentials: string, data: string): Promise<string[]> {
  const unit = `${name}.service`;
  const shown = await tryRun("systemctl", ["--user", "show", unit, "--property=LoadState,ActiveState,SubState,MainPID,NRestarts,ActiveEnterTimestamp"]);
  if (!shown.ok) return [`${unit}: ${shown.out}`];
  const lines = shown.out.trim().split("\n");
  if (lines.includes("LoadState=not-found")) lines.splice(0, lines.length, `${unit}: not installed`);
  return [
    ...lines,
    `Linger=${(await lingering()) ? "yes (starts at boot)" : "no (starts at login; loginctl enable-linger)"}`,
    `Credentials=${Object.keys(presentCredentials(credentials)).join(", ") || "none"}`,
    `Data=${data}`,
    ...(await versionLines(data)),
  ];
}

export function logs(name: string, follow: boolean, lines: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("journalctl", ["--user", "--unit", `${name}.service`, "--no-pager", "--lines", String(lines), ...(follow ? ["--follow"] : [])], { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Encrypts `value` to `file`; the value goes to systemd-creds on its stdin, never on a command line. */
function encryptTo(name: string, value: string, file: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("systemd-creds", ["--user", "encrypt", `--name=${name}`, "-", file], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`systemd-creds failed: ${err.trim()}`))));
    child.stdin.end(value);
  });
}

function decryptFrom(name: string, file: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("systemd-creds", ["--user", "decrypt", `--name=${name}`, file, "-"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`systemd-creds failed: ${err.trim()}`))));
  });
}

/** Encrypts a credential read from stdin. The file is made beside the old one and moved over it once it reads back. */
export async function storeCredential(name: string, value: string, dir: string): Promise<string> {
  const secret = value.replace(/\r?\n$/, "");
  if (!secret) throw new Error("the credential on stdin is empty");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, `${name}.cred`);
  const made = `${file}.new`;
  try {
    await encryptTo(name, secret, made);
    chmodSync(made, 0o600);
    if ((await decryptFrom(name, made)) !== secret) throw new Error("the encrypted credential does not read back as written");
    renameSync(made, file);
  } finally {
    rmSync(made, { force: true });
  }
  return file;
}

/** One credential's file, which a running service renews: checked, written, and read back. */
export interface CredentialStore {
  /** Throws when a credential could not be written here now. Writes nothing that stays. */
  check(): Promise<void>;
  /** Writes it and reads it back; throws when it does not read back equal. */
  write(value: string): Promise<void>;
  read(): Promise<string>;
}

export function credentialStore(name: CredentialName, dir: string): CredentialStore {
  const file = join(dir, `${name}.cred`);
  return {
    async check() {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const probe = join(dir, `.probe-${process.pid}`);
      try {
        await encryptTo(name, "probe", probe);
        if ((await decryptFrom(name, probe)) !== "probe") throw new Error("a probe did not read back");
        // Moving over the credential needs the folder to take a new name in it.
        renameSync(probe, `${probe}.moved`);
      } catch (error) {
        throw new Error(`${dir} cannot take a credential: ${(error as Error).message}`);
      } finally {
        rmSync(probe, { force: true });
        rmSync(`${probe}.moved`, { force: true });
      }
    },
    async write(value) {
      await storeCredential(name, value, dir);
      if ((await decryptFrom(name, file)) !== value) throw new Error("the stored credential does not read back as written");
    },
    async read() {
      return (await decryptFrom(name, file)).replace(/\r?\n$/, "");
    },
  };
}

export async function unitActive(name: string): Promise<boolean> {
  return (await unitProperty(name, "ActiveState").catch(() => "inactive")) === "active";
}

export async function restart(name: string): Promise<void> {
  await systemctl("restart", `${name}.service`);
}

export async function refreshUnit(flags: ServiceFlags): Promise<void> {
  const state = readState(flags.data);
  if (state) await writeUnit(flags, state);
}
