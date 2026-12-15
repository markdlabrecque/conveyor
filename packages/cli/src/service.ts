// `foundry service`: Foundry as a systemd user unit. Nothing here needs administrator
// rights: the unit lives under the user's own configuration, and its credentials are
// encrypted with systemd-creds --user, read from the unit's credentials directory.
import { execFile, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { lockPath, readHolder, SqliteJournal } from "@foundry/kernel";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The secrets a service can be given, each as a credential file of this name. */
export const CREDENTIALS = {
  "github-token": "FOUNDRY_GITHUB_TOKEN",
  "github-app-id": "FOUNDRY_GITHUB_APP_ID",
  "github-app-key": "FOUNDRY_GITHUB_APP_KEY",
  "gitlab-token": "FOUNDRY_GITLAB_TOKEN",
  "mcp-token": "FOUNDRY_MCP_TOKEN",
  "claude-oauth-token": "CLAUDE_CODE_OAUTH_TOKEN",
  "anthropic-api-key": "ANTHROPIC_API_KEY",
} as const;
export type CredentialName = keyof typeof CREDENTIALS;

export const isCredential = (name: string): name is CredentialName => Object.hasOwn(CREDENTIALS, name);

const config = () => process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
export const unitDirectory = () => join(config(), "systemd", "user");
/** Where a service keeps its journal, mirrors, cache and versions: outside every checkout. */
export const dataDirectory = (name: string) => join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "foundry", name);
export const credentialsDirectory = (name: string) => join(config(), "foundry", name, "credentials");

/** A service name is one word of letters, digits and dashes, so it is safe in a file name and in systemctl. */
export function serviceName(name: string): string {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw new Error(`--name takes lowercase letters, digits and dashes, not "${name}"`);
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
  /** More arguments of serve, such as the retention ages. */
  extra?: string[];
}

/** The unit's text. It names credential files, never a value. */
export function unitText(o: UnitOptions): string {
  const exec = [o.node, o.cli, "serve", "--factory", o.factory, "--data", o.data, "--executor", o.executor, "--stop-seconds", String(o.stopSeconds), ...(o.extra ?? [])];
  return [
    "[Unit]",
    `Description=Foundry (${o.name}): takes labelled tickets to merge requests`,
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
    // systemd's user manager leaves the stopped unit's credentials folder behind, and the next start then fails with "File exists".
    "ExecStopPost=-/usr/bin/rm -rf %t/systemd/temporary-credentials/%n",
    `Environment=${word(`PATH=${o.path}`)}`,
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
  /** A factory outside the copy of Foundry, when one was named; otherwise the copy's own factory/ is used. */
  factory?: string;
  data: string;
  executor: "docker" | "local";
  credentials: string;
  stopSeconds: number;
  start: boolean;
  retention: string[];
}

/** What the data folder remembers about the installed versions. */
export interface State {
  /** The checkout the versions are copied from. */
  source: string;
  factory: string | null;
  /** Full commit ids: the one the unit runs, and the one before it (the rollback target). */
  current: string;
  previous: string | null;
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

function writeUnit(flags: ServiceFlags, state: State): string {
  const file = join(unitDirectory(), `${flags.name}.service`);
  const copy = versionDirectory(flags.data, state.current);
  mkdirSync(unitDirectory(), { recursive: true });
  writeFileSync(file, unitText({
    name: flags.name, node: process.execPath, cli: join(copy, "packages", "cli", "src", "foundry.ts"),
    factory: state.factory ?? copy, data: flags.data, executor: flags.executor, credentials: presentCredentials(flags.credentials),
    stopSeconds: flags.stopSeconds, extra: flags.retention, path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  }));
  return file;
}

/** The folder of the nearest git worktree around `dir`, or null. `dir` need not exist yet. */
export async function worktreeAround(dir: string): Promise<string | null> {
  let at = resolve(dir);
  while (!existsSync(at)) at = dirname(at);
  const found = await tryRun("git", ["-C", at, "rev-parse", "--show-toplevel"]);
  return found.ok ? found.out.trim() : null;
}

const gitIn = async (dir: string, ...args: string[]) => (await run("git", ["-C", dir, ...args])).stdout.trim();

/** A copy of Foundry at `commit`, with its packages, in the data folder; refused when its definitions do not validate. */
async function prepareVersion(source: string, commit: string, data: string, factory: string | null, log: (line: string) => void): Promise<string> {
  const dir = versionDirectory(data, commit);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  try {
    log(`copying ${commit.slice(0, 12)} from ${source}`);
    await run("git", ["clone", "--quiet", "--no-hardlinks", "--no-checkout", source, dir]);
    await gitIn(dir, "checkout", "--quiet", "--detach", commit);
    await gitIn(dir, "remote", "remove", "origin");
    log("installing its packages");
    await run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: dir, maxBuffer: 1 << 24 });
    log("validating its definitions");
    const checked = await tryRun(process.execPath, [join(dir, "packages", "cli", "src", "foundry.ts"), "validate", "--factory", factory ?? dir]);
    if (!checked.ok) throw new Error(`the definitions of ${commit.slice(0, 12)} do not validate:\n${checked.out}`);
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
    const holder = active === "active" && Number(main) > 0 ? readHolder(lockPath(factory)) : null;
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

/** Moves a checkout's .foundry to the data folder, which must hold no journal yet. */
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
  const start = async (to: State) => {
    writeState(flags.data, to);
    writeUnit(flags, to);
    await systemctl("daemon-reload");
    await tryRun("systemctl", ["--user", "reset-failed", unit]);
    await systemctl("restart", unit);
    return healthy(flags.name, to.factory ?? versionDirectory(flags.data, to.current), 45_000, 3_000);
  };
  log(`starting ${target.current.slice(0, 12)}`);
  const result = await start(target);
  if (result.ok) return { ok: true, lines: [...lines, `now running ${target.current.slice(0, 12)}: ${result.why}`] };
  lines.push(`${target.current.slice(0, 12)} did not start: ${result.why}`);
  await tryRun("systemctl", ["--user", "stop", unit]);
  log(`going back to ${state.current.slice(0, 12)}`);
  const back = await start(state);
  lines.push(back.ok ? `went back to ${state.current.slice(0, 12)}: ${back.why}` : `the previous version did not start either: ${back.why}. The journal copy above is the way back for the data`);
  return { ok: false, lines };
}

/** Keeps the current and the previous version, and removes the others. */
function prune(data: string, state: State): void {
  const keep = new Set([state.current, state.previous].filter(Boolean).map((c) => versionDirectory(data, c!)));
  const root = join(data, "versions");
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root)) if (!keep.has(join(root, entry))) rmSync(join(root, entry), { recursive: true, force: true });
}

export async function install(flags: ServiceFlags, options: InstallOptions, log: (line: string) => void = () => {}): Promise<string[]> {
  const out: string[] = [];
  const around = await worktreeAround(flags.data);
  if (around && !options.force) {
    throw new Error(`${flags.data} is inside the git worktree ${around}: the service's journal would be lost with it. Choose a folder outside (--data), or --force`);
  }
  if (options.moveExisting) out.push(moveExisting(join(flags.factory ?? options.source, ".foundry"), flags.data));
  const commit = await resolveCommit(options.source, options.commit ?? "HEAD");
  await prepareVersion(options.source, commit, flags.data, flags.factory ?? null, log);
  const earlier = readState(flags.data);
  const state: State = { source: options.source, factory: flags.factory ?? null, current: commit, previous: earlier && earlier.current !== commit ? earlier.current : earlier?.previous ?? null };
  writeState(flags.data, state);
  const file = writeUnit(flags, state);
  await systemctl("daemon-reload");
  await systemctl("enable", `${flags.name}.service`);
  prune(flags.data, state);
  out.push(`unit: ${file}`, `data: ${flags.data}`, `running copy: ${versionDirectory(flags.data, commit)} (${commit.slice(0, 12)})`,
    `credentials: ${Object.keys(presentCredentials(flags.credentials)).join(", ") || "none yet (foundry service credential <name>)"}`);
  if (flags.start) await systemctl("restart", `${flags.name}.service`);
  if (!(await lingering())) out.push("lingering is off, so the service starts at your login, not at boot: run `loginctl enable-linger` once to start it at boot");
  return out;
}

export async function upgrade(flags: ServiceFlags, to: string | undefined, source: string | undefined, log: (line: string) => void): Promise<{ ok: boolean; lines: string[] }> {
  const state = readState(flags.data);
  if (!state) throw new Error(`${flags.name} is not installed here (no ${statePath(flags.data)})`);
  const from = source ?? state.source;
  if (!existsSync(from)) throw new Error(`the source checkout ${from} is gone: name another with --source`);
  const commit = await resolveCommit(from, to ?? "HEAD");
  if (commit === state.current) return { ok: true, lines: [`already running ${commit.slice(0, 12)}`] };
  await prepareVersion(from, commit, flags.data, state.factory, log);
  const target: State = { source: from, factory: state.factory, current: commit, previous: state.current };
  const result = await switchTo(flags, state, target, log);
  prune(flags.data, result.ok ? target : state);
  return result;
}

export async function rollback(flags: ServiceFlags, log: (line: string) => void): Promise<{ ok: boolean; lines: string[] }> {
  const state = readState(flags.data);
  if (!state) throw new Error(`${flags.name} is not installed here (no ${statePath(flags.data)})`);
  if (!state.previous || !existsSync(versionDirectory(flags.data, state.previous))) throw new Error("there is no previous version kept to go back to");
  const target: State = { ...state, current: state.previous, previous: state.current };
  return switchTo(flags, state, target, log);
}

/** Lines for `foundry status`: the commit that runs and whether the source has a newer one. */
export async function versionLines(data: string): Promise<string[]> {
  const state = readState(data);
  if (!state) return [];
  const where = state.factory ?? versionDirectory(data, state.current);
  const holder = existsSync(where) ? readHolder(lockPath(where)) : null;
  const running = holder ? state.current : null;
  const lines = [running ? `commit: ${running.slice(0, 12)}` : `commit: ${state.current.slice(0, 12)} installed, not running`];
  if (state.previous) lines.push(`previous: ${state.previous.slice(0, 12)} (foundry service rollback)`);
  if (!existsSync(state.source)) return [...lines, `source: ${state.source} is gone; foundry service upgrade --source <checkout> names another`];
  const head = await gitIn(state.source, "rev-parse", "HEAD").catch(() => null);
  if (!head) return [...lines, `source: ${state.source} is not a git checkout any more`];
  if (head === state.current) return [...lines, "source: no newer commit"];
  const ahead = await gitIn(state.source, "rev-list", "--count", `${state.current}..${head}`).catch(() => "0");
  return [...lines, Number(ahead) > 0 ? `source: ${ahead} newer commit(s), at ${head.slice(0, 12)}; foundry service upgrade` : `source: at ${head.slice(0, 12)}, which does not build on the running commit`];
}

export async function uninstall(name: string, credentials: string, purge: boolean): Promise<string[]> {
  const unit = `${name}.service`;
  await tryRun("systemctl", ["--user", "disable", "--now", unit]);
  rmSync(join(unitDirectory(), unit), { force: true });
  await systemctl("daemon-reload");
  await tryRun("systemctl", ["--user", "reset-failed", unit]);
  if (purge) rmSync(credentials, { recursive: true, force: true });
  return [`removed ${unit}`, purge ? "removed its credentials" : `kept its credentials in ${credentials} (--purge-credentials removes them)`];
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

/** Encrypts a credential read from stdin. The value goes to systemd-creds on its stdin, never on a command line. */
export async function storeCredential(name: string, value: string, dir: string): Promise<string> {
  const secret = value.replace(/\r?\n$/, "");
  if (!secret) throw new Error("the credential on stdin is empty");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, `${name}.cred`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("systemd-creds", ["--user", "encrypt", `--name=${name}`, "-", file], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`systemd-creds failed: ${err.trim()}`))));
    child.stdin.end(secret);
  });
  chmodSync(file, 0o600);
  return file;
}

export function refreshUnit(flags: ServiceFlags): void {
  const state = readState(flags.data);
  if (state) writeUnit(flags, state);
}
