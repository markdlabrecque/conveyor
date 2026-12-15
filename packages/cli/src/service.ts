// `foundry service`: Foundry as a systemd user unit. Nothing here needs administrator
// rights: the unit lives under the user's own configuration, and its credentials are
// encrypted with systemd-creds --user, read from the unit's credentials directory.
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  factory: string;
  data: string;
  executor: "docker" | "local";
  credentials: string;
  stopSeconds: number;
  start: boolean;
  retention: string[];
}

function writeUnit(flags: ServiceFlags): string {
  const file = join(unitDirectory(), `${flags.name}.service`);
  mkdirSync(unitDirectory(), { recursive: true });
  writeFileSync(file, unitText({
    name: flags.name, node: process.execPath, cli: fileURLToPath(new URL("./foundry.ts", import.meta.url)),
    factory: flags.factory, data: flags.data, executor: flags.executor, credentials: presentCredentials(flags.credentials),
    stopSeconds: flags.stopSeconds, extra: flags.retention, path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  }));
  return file;
}

export async function install(flags: ServiceFlags): Promise<string[]> {
  const file = writeUnit(flags);
  await systemctl("daemon-reload");
  await systemctl("enable", `${flags.name}.service`);
  if (flags.start) await systemctl("restart", `${flags.name}.service`);
  const out = [`unit: ${file}`, `credentials: ${Object.keys(presentCredentials(flags.credentials)).join(", ") || "none yet (foundry service credential <name>)"}`];
  if (!(await lingering())) out.push("lingering is off, so the service starts at your login, not at boot: run `loginctl enable-linger` once to start it at boot");
  return out;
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

export async function status(name: string, credentials: string): Promise<string[]> {
  const unit = `${name}.service`;
  const shown = await tryRun("systemctl", ["--user", "show", unit, "--property=LoadState,ActiveState,SubState,MainPID,NRestarts,ActiveEnterTimestamp"]);
  if (!shown.ok) return [`${unit}: ${shown.out}`];
  const lines = shown.out.trim().split("\n");
  if (lines.includes("LoadState=not-found")) lines.splice(0, lines.length, `${unit}: not installed`);
  return [
    ...lines,
    `Linger=${(await lingering()) ? "yes (starts at boot)" : "no (starts at login; loginctl enable-linger)"}`,
    `Credentials=${Object.keys(presentCredentials(credentials)).join(", ") || "none"}`,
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

export { writeUnit as refreshUnit };
