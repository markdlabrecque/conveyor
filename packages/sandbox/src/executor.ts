// One Docker container per run. The work container sits on a network with no
// way out but the proxy; the repository goes in and comes out as git bundles,
// so git on this computer never runs inside a tree the run could write to.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import {
  bothNames,
  alive, configSyncOf, drupalSettings, git, patch, processStart, revParse, rewriteScript, siteExcludes, wpConfig, type BrowseRequest, type Browsed, type CaptureRequest, type Captured, type CommandResult, type Environment,
  type Executor, type RunSpec, type Service, type SiteLoad, type Workspace,
} from "@conveyor/kernel";
import { browse } from "./browser.ts";
import { capture } from "./capture.ts";
import { docker, lines, tryDocker, type DockerResult } from "./docker.ts";
import { CLAUDE_CODE_VERSION, PI_VERSION, ensureImage, IMAGE_LABEL, NODE_IMAGE, runImage } from "./images.ts";

export const PRESETS: { [name: string]: string[] } = {
  npm: ["registry.npmjs.org"],
  pypi: ["pypi.org", "files.pythonhosted.org"],
  crates: ["crates.io", "index.crates.io", "static.crates.io"],
  go: ["proxy.golang.org", "sum.golang.org"],
  composer: ["repo.packagist.org", "packagist.org"],
};

/** The names setup may reach: each entry is a preset's name or a host name. */
export function egressHosts(...lists: (string[] | undefined)[]): string[] {
  return [...new Set(lists.flatMap((list) => list ?? []).flatMap((entry) => PRESETS[entry] ?? [entry]))].sort();
}

export interface DockerExecutorOptions {
  /** Where the model route leads, and the header the proxy adds. The credential stays outside the run's container. */
  model?: { upstream: string; header: "authorization" | "x-api-key"; value: string };
  /** How long each of an environment's setup commands may take. */
  setupTimeoutMs?: number;
  /** Where package caches are kept, one file per project, image and lockfile hash. Without it no cache is used. */
  cacheDir?: string;
}

export interface ModelRoute {
  /** What a process in the container needs: the proxy's address and a token that only opens this route. */
  env: { [name: string]: string };
  /** The OTLP posts the run made to the proxy since the last call. */
  telemetry(): Promise<Telemetry[]>;
  close(): Promise<void>;
}

/** A container with no repository and nothing of this computer's: the image's programs, and a model route through its proxy. */
export interface Box {
  container: string;
  openModelRoute(): Promise<ModelRoute>;
  spawn(args: string[], env?: { [name: string]: string }): ChildProcessWithoutNullStreams;
  dispose(): Promise<void>;
}

export interface Telemetry { path: string; type: string; body: Buffer }

export interface SandboxWorkspace extends Workspace {
  container: string;
  /** A bare repository on this computer holding the base commit and every step's ref. */
  hostRepo: string;
  openModelRoute(): Promise<ModelRoute>;
  /** A process in the container with its pipes left open. Variables are named, never put on the command line. */
  spawn(args: string[], env?: { [name: string]: string }): ChildProcessWithoutNullStreams;
}

const PROXY = "conveyor-proxy:3128";
const CACHE_HOME = "/home/conveyor";
/** What the package cache holds, inside the container's home. */
export const CACHE_PATHS = [".cache/npm", ".cache/composer", ".cargo/registry"];
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "composer.lock", "Cargo.lock"]);
const RUN_LABEL = "conveyor.run";
/** Where a site's copy answers inside the run's container. */
const SITE_PORT = 8080;

/** The services whose data is copied and put back before gates: not those that keep it, such as a site's database. */
export function resettable(services: Service[]): Service[] {
  return services.filter((service) => !service.keep);
}
const OWNER_LABEL = "conveyor.owner";

const owner = `${process.pid}:${processStart(process.pid) ?? ""}`;
const labels = (runId: string) => ["--label", `${RUN_LABEL}=${runId}`, "--label", `${OWNER_LABEL}=${owner}`];
/** What every container Conveyor starts is held to. */
const confined = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"];

type Kind = "container" | "network" | "volume";
const LIST: Record<Kind, string[]> = {
  container: ["ps", "--all", "--quiet", "--no-trunc"],
  network: ["network", "ls", "--quiet"],
  volume: ["volume", "ls", "--quiet"],
};
const REMOVE: Record<Kind, string[]> = {
  container: ["rm", "--force", "--volumes"],
  network: ["network", "rm"],
  volume: ["volume", "rm", "--force"],
};
/** Containers first: a network or a volume in use cannot be removed. */
const KINDS: Kind[] = ["container", "network", "volume"];

async function list(kind: Kind, filter: string): Promise<string[]> {
  return lines(await docker([...LIST[kind], "--filter", `label=${filter}`]));
}

async function remove(kind: Kind, id: string): Promise<void> {
  const result = await tryDocker([...REMOVE[kind], id]);
  // Another engine's sweep may have taken it first.
  if (result.code !== 0 && !/no such|not found|already in progress/i.test(result.stderr)) {
    throw new Error(`could not remove ${kind} ${id}: ${result.stderr.trim()}`);
  }
}

async function removeRun(runId: string): Promise<void> {
  for (const kind of KINDS) {
    for (const label of bothNames(RUN_LABEL)) for (const id of await list(kind, `${label}=${runId}`)) await remove(kind, id);
  }
}

/**
 * The credential as a header can carry it. A long token copied from a terminal
 * picks up line breaks and spaces, and no token or key holds any.
 */
function credential(pasted: string): string {
  const value = pasted.replace(/\s/g, "");
  // The message never quotes the value.
  if (/[^\x21-\x7e]/.test(value)) throw new Error("the model credential holds a character that cannot be sent in a header; copy it again");
  return value;
}

export class DockerExecutor implements Executor {
  #options: DockerExecutorOptions;
  #live = new Set<string>();

  constructor(options: DockerExecutorOptions = {}) {
    this.#options = options.model ? { ...options, model: { ...options.model, value: credential(options.model.value) } } : options;
  }

  async describe(environment: Environment) {
    return { image: await runImage(environment), claudeCode: CLAUDE_CODE_VERSION, pi: PI_VERSION };
  }

  /** Removes what engines that no longer run left behind. A live engine's runs are left alone. */
  async sweep(): Promise<void> {
    for (const kind of KINDS) {
      const labelled = new Set((await Promise.all(bothNames(RUN_LABEL).map((label) => list(kind, label)))).flat());
      for (const id of labelled) {
        // A thing carries one owner label or the other, so the two printed together are its owner.
        const at = kind === "container" ? ".Config.Labels" : ".Labels";
        const format = bothNames(OWNER_LABEL).map((label) => `{{index ${at} "${label}"}}`).join("");
        const inspect = kind === "container" ? ["inspect", "--format", format, id] : [kind, "inspect", "--format", format, id];
        const found = await tryDocker(inspect);
        if (found.code !== 0) continue;
        const [pid, start] = found.stdout.trim().split(":");
        if (!alive(Number(pid), start || null)) await remove(kind, id);
      }
    }
  }

  /**
   * A container for work that has no repository: read-only, with a memory-held
   * /tmp, no volume, and no way out but its proxy's model route. It is labelled
   * as a run is, so that sweep() and disposeAllSync() remove it too.
   */
  async box(id: string): Promise<Box> {
    const image = await runImage({ type: "environment", id, image: NODE_IMAGE });
    const name = `conveyor-${id}`;
    const [internal, external, proxy] = [`${name}-internal`, `${name}-external`, `${name}-proxy`];
    const dispose = async () => {
      await removeRun(id);
      this.#live.delete(id);
    };
    this.#live.add(id);
    try {
      await docker(["network", "create", "--internal", "--opt", "com.docker.network.bridge.gateway_mode_ipv4=isolated", ...labels(id), internal]);
      await docker(["network", "create", ...labels(id), external]);
      await startProxy(id, proxy, internal, external, this.#options.model);
      await docker([
        "run", "--detach", "--name", name, "--hostname", "conveyor", ...labels(id), ...confined, "--user", "1000:1000",
        "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
        "--pids-limit", "256", "--memory", "1g", "--memory-swap", "1g", "--cpus", "1", "--network", internal,
        "--workdir", "/tmp", "--env", "HOME=/tmp", "--env", "NO_PROXY=conveyor-proxy", "--env", `HTTP_PROXY=http://${PROXY}`, "--env", `HTTPS_PROXY=http://${PROXY}`,
        "--entrypoint", "sh", image, "-c", "while :; do sleep 3600 & wait $!; done",
      ]);
    } catch (error) {
      await dispose().catch(() => {});
      throw error;
    }
    return {
      container: name,
      openModelRoute: () => openRoute(proxy, this.#options.model, async () => []),
      spawn: (args, env = {}) => execSpawn(name, args, env),
      dispose,
    };
  }

  /** For a signal handler: removes this process's runs before it exits. */
  disposeAllSync(): void {
    for (const runId of this.#live) {
      for (const kind of KINDS) {
        try {
          const ids = lines(execFileSync("docker", [...LIST[kind], "--filter", `label=${RUN_LABEL}=${runId}`], { encoding: "utf8" }));
          for (const id of ids) execFileSync("docker", [...REMOVE[kind], id], { stdio: "ignore" });
        } catch {
          // The next engine's sweep removes what is left.
        }
      }
    }
  }

  async prepare(run: RunSpec): Promise<SandboxWorkspace> {
    let image = run.image ?? (await runImage(run.environment));
    // An image built before the rename keeps the home folder and Pi under the old name, where nothing looks any
    // more: its run goes on in one built from the run's own pinned environment.
    const marks = bothNames(IMAGE_LABEL).map((label) => `{{index .Config.Labels "${label.split("=")[0]}"}}`).join("/");
    if ((await docker(["image", "inspect", "--format", marks, image])).trim() === "/1") image = await runImage(run.environment);
    await removeRun(run.runId);
    await mkdir(run.dir, { recursive: true });
    const hostRepo = await hostRepository(run);
    this.#live.add(run.runId);
    const workspace = new ContainerWorkspace(run, image, hostRepo, this.#options, () => this.#live.delete(run.runId));
    try {
      await this.#start(run, image, workspace);
      return workspace;
    } catch (error) {
      await workspace.dispose();
      throw error;
    }
  }

  async #start(run: RunSpec, image: string, workspace: ContainerWorkspace): Promise<void> {
    const { runId, environment } = run;
    const { internal, external, volume, proxy, container } = workspace.names;
    // Isolated: this computer gets no address on the run's network, so nothing here is reachable from it.
    await docker(["network", "create", "--internal", "--opt", "com.docker.network.bridge.gateway_mode_ipv4=isolated", ...labels(runId), internal]);
    await docker(["network", "create", ...labels(runId), external]);
    await docker(["volume", "create", ...labels(runId), volume]);

    await startProxy(runId, proxy, internal, external, this.#options.model);

    const services = environment.services ?? [];
    for (const service of services) await startService(runId, internal, `${container}-${service.name}`, service);

    const limits = environment.limits ?? {};
    const memory = `${limits.memoryMb ?? 4096}m`;
    const noProxy = ["localhost", "127.0.0.1", "conveyor-proxy", ...services.map((s) => s.name)].join(",");
    const env = {
      HOME: "/home/conveyor",
      // Package managers keep their caches here, which the package cache fills from setup and restores into later runs.
      npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false", npm_config_cache: `${CACHE_HOME}/.cache/npm`, COMPOSER_CACHE_DIR: `${CACHE_HOME}/.cache/composer`, CARGO_HOME: `${CACHE_HOME}/.cargo`,
      HTTP_PROXY: `http://${PROXY}`, HTTPS_PROXY: `http://${PROXY}`, http_proxy: `http://${PROXY}`, https_proxy: `http://${PROXY}`,
      NO_PROXY: noProxy, no_proxy: noProxy, NODE_USE_ENV_PROXY: "1",
      // The identity is git configuration, not GIT_AUTHOR_*: those variables outrank `git -c user.name=...`, so a
      // project's tests that commit as someone else would get Conveyor's name instead.
      GIT_CONFIG_GLOBAL: "/tmp/conveyor.gitconfig",
    };
    await docker([
      "run", "--detach", "--name", container, "--hostname", "conveyor", ...labels(runId), ...confined, "--user", "1000:1000",
      "--pids-limit", String(limits.pids ?? 512), "--memory", memory, "--memory-swap", memory,
      "--cpus", String(limits.cpus ?? 2), "--network", internal, "--mount", `type=volume,source=${volume},target=/workspace`,
      "--workdir", "/workspace", ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      // The image's own shell is process 1 and collects what ends; Docker's --init would mount a file of this computer's.
      "--entrypoint", "sh", image, "-c", "while :; do sleep 3600 & wait $!; done",
    ]);

    await docker(["exec", container, ...withUmask(["sh", "-c", 'git config --file /tmp/conveyor.gitconfig user.name Conveyor && git config --file /tmp/conveyor.gitconfig user.email conveyor@localhost'])]);
    await workspace.cloneIn();
  }
}

/** The proxy of one run or box, joined to its internal network and to the outside. It waits until it answers. */
async function startProxy(id: string, proxy: string, internal: string, external: string, model: DockerExecutorOptions["model"]): Promise<void> {
  await ensureImage(NODE_IMAGE);
  const source = await readFile(new URL("./proxy.mjs", import.meta.url), "utf8");
  await docker([
    "create", "--name", proxy, ...labels(id), ...confined, "--user", "1000:1000", "--read-only", "--pids-limit", "256",
    "--memory", "256m", "--network", internal, "--network-alias", "conveyor-proxy",
    // Named without values, so that the credential is never on a command line.
    "--env", "CONVEYOR_UPSTREAM", "--env", "CONVEYOR_HEADER_NAME", "--env", "CONVEYOR_HEADER_VALUE",
    "--entrypoint", "node", NODE_IMAGE, "--input-type=module", "--eval", source,
  ], {
    env: {
      CONVEYOR_UPSTREAM: model?.upstream ?? "",
      CONVEYOR_HEADER_NAME: model?.header ?? "",
      CONVEYOR_HEADER_VALUE: model ? (model.header === "authorization" ? `Bearer ${model.value}` : model.value) : "",
    },
  });
  await docker(["network", "connect", external, proxy]);
  await docker(["start", proxy]);
  await control(proxy, {});
}

/** Tells a proxy what is open now. It waits for a proxy that is still starting. */
async function control(proxy: string, change: { hosts?: string[]; open?: boolean; model?: string | null; drain?: true }, stdoutFile?: string): Promise<void> {
  const send = `for (let n = 0; ; n++) {
      try { process.stdout.write(await (await fetch("http://127.0.0.1:9000/", { method: "POST", body: process.argv[1] })).text()); break; }
      catch (error) { if (n > 200) throw error; await new Promise((r) => setTimeout(r, 50)); }
    }`;
  await docker(["exec", "--env", "NODE_USE_ENV_PROXY=0", proxy, "node", "--input-type=module", "--eval", send, JSON.stringify(change)], { ...(stdoutFile && { stdoutFile }) });
}

/** Opens the model route with a token of its own, which opens nothing else. */
async function openRoute(proxy: string, model: DockerExecutorOptions["model"], drain: () => Promise<Telemetry[]>): Promise<ModelRoute> {
  if (!model) throw new Error("no model credential is configured");
  const token = `conveyor-route-${randomBytes(24).toString("hex")}`;
  await control(proxy, { model: token });
  const name = model.header === "authorization" ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
  return {
    env: { ANTHROPIC_BASE_URL: `http://${PROXY}`, [name]: token },
    telemetry: drain,
    close: () => control(proxy, { model: null }),
  };
}

/**
 * Wraps a command run by `docker exec` in a work container or box so that files it makes are writable only by
 * their owner. Under Docker 29 `docker exec` starts with umask 0000 though the container's main process has 0022,
 * which failed FLG-6. Because of `exec`, the command keeps the same process, pipes, signals and exit code.
 */
export function withUmask(args: string[]): string[] {
  return ["sh", "-c", 'umask 022; exec "$@"', "sh", ...args];
}

/**
 * `docker exec` with its pipes left open. Variables are named, never put on the command line, except `PATH` and `HOME`:
 * these go to the container as values, so that the host's `docker` is looked up in, and reads its settings from, the host's own.
 */
function execSpawn(container: string, args: string[], env: { [name: string]: string }): ChildProcessWithoutNullStreams {
  const names = Object.entries(env).flatMap(([name, value]) => ["--env", name === "PATH" || name === "HOME" ? `${name}=${value}` : name]);
  const { PATH, HOME, ...rest } = env;
  return spawn("docker", ["exec", "--interactive", ...names, container, ...withUmask(args)], { env: { ...process.env, ...rest } });
}

async function startService(runId: string, network: string, name: string, service: Service): Promise<void> {
  await ensureImage(service.image);
  await docker([
    "run", "--detach", "--name", name, ...labels(runId), ...confined,
    // What a database image needs to hand its files to its own user.
    ...["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"].flatMap((c) => ["--cap-add", c]),
    "--pids-limit", "512", "--memory", `${service.memoryMb ?? 2048}m`, "--memory-swap", `${service.memoryMb ?? 2048}m`, "--network", network, "--network-alias", service.name,
    // Its data in a volume of its own, which a reset can put back as it was.
    ...(service.data ? ["--mount", `type=volume,target=${service.data}`] : []),
    ...Object.entries(service.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    service.image, ...(service.command ?? []),
  ]);
  await waitReady(name, service);
}

async function waitReady(name: string, service: Service): Promise<void> {
  if (!service.ready) return;
  await docker(["exec", name, "sh", "-c", 'n=0; until sh -c "$0"; do n=$((n+1)); [ $n -lt 120 ] || exit 1; sleep 0.5; done', service.ready]);
}

/** What a helper that copies a service's data is allowed: the service's own capabilities, and no network. */
const COPY = (runId: string, name: string, service: Service, snapshot: string, script: string) => [
  "run", "--rm", ...labels(runId), ...confined, ...["CHOWN", "DAC_OVERRIDE", "FOWNER"].flatMap((c) => ["--cap-add", c]),
  "--network", "none", "--user", "0", "--volumes-from", name, "--mount", `type=volume,source=${snapshot},target=/conveyor-snapshot`,
  "--entrypoint", "sh", service.image, "-c", script, service.data!,
];

/**
 * The files git ignores, which a reset leaves alone: kept before the app runs, put back after it. A folder that is
 * ignored as a whole is one entry, so what a gate built there (target/, node_modules/) stays, and is not copied.
 */
const LIST_IGNORED = "git ls-files -z --others --ignored --exclude-standard --directory | LC_ALL=C sort -z";
const KEEP_IGNORED = `set -e; d=/tmp/conveyor-ignored; rm -rf $d; mkdir $d; ${LIST_IGNORED} > $d/before
{ grep -zv '/$' $d/before || true; } | tar --create --file $d/files.tar --null --verbatim-files-from --files-from -`;
const RESTORE_IGNORED = `set -e; d=/tmp/conveyor-ignored; ${LIST_IGNORED} > $d/after
LC_ALL=C comm -z -13 $d/before $d/after | xargs -0 -r rm -rf --
tar --extract --preserve-permissions --file $d/files.tar; rm -rf $d`;

/** A bare repository holding the history of the base commit, and of a commit the run merges in, and nothing else of the project's. */
async function hostRepository(run: RunSpec): Promise<string> {
  const dir = join(run.dir, "repo.git");
  if (!existsSync(join(dir, "HEAD"))) await git(run.dir, "init", "--quiet", "--bare", dir);
  // Each looked for by itself: a retried run has the folder of its first try, which may hold only one.
  for (const [ref, commit] of [["refs/conveyor/base", run.baseCommit], ["refs/conveyor/merge", run.merge]] as const) {
    if (commit && !(await revParse(dir, ref).catch(() => null))) await git(dir, "fetch", "--quiet", "--no-tags", run.repo, `${commit}:${ref}`);
  }
  return dir;
}

class ContainerWorkspace implements SandboxWorkspace {
  dir = "/workspace";
  container: string;
  hostRepo: string;
  names: { internal: string; external: string; volume: string; proxy: string; container: string };
  #run: RunSpec;
  #options: DockerExecutorOptions;
  #released: () => void;
  #image: string;
  cache: "filled" | "hit" | "none" = "none";
  /** The closing of an opened network, which every later command in the container waits for. */
  #closing: Promise<void> | null = null;
  /** The site this run serves, once loaded: served again after every restart, its files written again after every reset. */
  #site: SiteLoad | null = null;

  constructor(run: RunSpec, image: string, hostRepo: string, options: DockerExecutorOptions, released: () => void) {
    this.#image = image;
    const name = `conveyor-${run.runId}`;
    this.names = { internal: `${name}-internal`, external: `${name}-external`, volume: `${name}-workspace`, proxy: `${name}-proxy`, container: name };
    this.container = name;
    this.hostRepo = hostRepo;
    this.#run = run;
    this.#options = options;
    this.#released = released;
  }

  control(change: Parameters<typeof control>[1], stdoutFile?: string): Promise<void> {
    return control(this.names.proxy, change, stdoutFile);
  }

  #exec(args: string[], options: Parameters<typeof tryDocker>[1] = {}): Promise<DockerResult> {
    return tryDocker(["exec", ...(options.input === undefined ? [] : ["--interactive"]), this.container, ...withUmask(args)], options);
  }

  async #shell(script: string, args: string[] = [], options: Parameters<typeof tryDocker>[1] = {}): Promise<string> {
    const result = await this.#exec(["sh", "-c", script, "sh", ...args], options);
    if (result.code !== 0) throw new Error(`in the run's container: ${(result.stderr || result.stdout).trim().slice(-2000)}`);
    return result.stdout;
  }

  async cloneIn(): Promise<void> {
    const bundle = join(this.#run.dir, "in.bundle");
    await git(this.hostRepo, "bundle", "create", bundle, "--glob=refs/conveyor/*", "--glob=refs/foundry/*");
    try {
      await this.#shell(
        'cat > /tmp/in.bundle && git init --quiet /workspace && git fetch --quiet /tmp/in.bundle "refs/conveyor/*:refs/conveyor/*" "refs/foundry/*:refs/foundry/*" ' +
        '&& git checkout --quiet --detach "$1" && rm /tmp/in.bundle',
        [this.#run.baseCommit], { input: await readFile(bundle) },
      );
    } finally {
      await rm(bundle, { force: true });
    }
  }

  get repository() { return this.hostRepo; }

  async bring(repo: string, commit: string): Promise<void> {
    await git(this.hostRepo, "fetch", "--quiet", "--no-tags", repo, `+${commit}:refs/conveyor/merge`);
    const bundle = join(this.#run.dir, "merge.bundle");
    try {
      await git(this.hostRepo, "bundle", "create", bundle, "refs/conveyor/merge", `^${this.#run.baseCommit}`);
      await docker(["start", this.container]);
      await this.#shell(
        'cat > /tmp/merge.bundle && git fetch --quiet /tmp/merge.bundle "+refs/conveyor/merge:refs/conveyor/merge" && rm /tmp/merge.bundle',
        [], { input: await readFile(bundle) },
      );
    } finally {
      await rm(bundle, { force: true });
    }
  }

  diff(from: string, to: string) { return patch(this.hostRepo, from, to); }

  /** The cache file for this project, image and lockfiles of the base commit; null when there is nothing to key it on. */
  async #cacheFile(): Promise<string | null> {
    const dir = this.#options.cacheDir;
    if (!dir) return null;
    const names = (await git(this.hostRepo, "ls-tree", "-r", "--name-only", this.#run.baseCommit)).split("\n").filter((n) => LOCKFILES.has(basename(n)));
    if (!names.length) return null;
    const hash = createHash("sha256").update(`${this.#run.project ?? ""}\0${this.#image}\0`);
    for (const name of names.sort()) hash.update(`${name}\0${await git(this.hostRepo, "show", `${this.#run.baseCommit}:${name}`)}\0`);
    await mkdir(dir, { recursive: true });
    return join(dir, `${hash.digest("hex").slice(0, 32)}.tar`);
  }

  /**
   * The only time the run reaches the network, besides the one fetch of changed packages. Setup sees the base
   * commit only, also on a resume: what a run wrote never runs while the network is open. A cache that an earlier
   * setup of this project filled is copied in first, and only this setup of a first run fills one.
   */
  async setup(): Promise<void> {
    const { environment, egress } = this.#run;
    if (!environment.setup?.length) return this.#snapshotServices();
    const cacheFile = await this.#cacheFile();
    const done = join(this.#run.dir, "setup-done");
    if (cacheFile && existsSync(cacheFile)) {
      await this.#exec(["tar", "-x", "-f", "-", "-C", CACHE_HOME], { input: await readFile(cacheFile) });
      this.cache = "hit";
    }
    await this.control({ hosts: egressHosts(environment.egress, egress) });
    try {
      for (const command of environment.setup) {
        const signal = AbortSignal.timeout(this.#options.setupTimeoutMs ?? 15 * 60_000);
        const { exitCode, output } = await this.run(command, signal);
        if (exitCode !== 0) throw new Error(`setup command "${command}" exited ${exitCode}: ${output.trim().slice(-2000)}`);
      }
    } finally {
      await this.control({ hosts: [] });
    }
    // Filled once, from the setup of the run's own first start: nothing an agent wrote can reach a later run through it.
    if (cacheFile && !existsSync(cacheFile) && !existsSync(done)) await this.#fillCache(cacheFile);
    await writeFile(done, "");
    await this.restart();
    await this.#snapshotServices();
  }

  async #fillCache(file: string): Promise<void> {
    const temp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    const made = await this.#exec(["sh", "-c", `cd ${CACHE_HOME} && tar -c -f - $(ls -d ${CACHE_PATHS.join(" ")} 2>/dev/null)`], { stdoutFile: temp });
    if (made.code !== 0) {
      await rm(temp, { force: true });
      return;
    }
    await chmod(temp, 0o444);
    await rename(temp, file);
    this.cache = "filled";
  }

  /** The packages of the folders a step changed. Only their registries are open, and no install script runs while they are. */
  async fetchDependencies(change: { base: string; commands: { fetch: string; build: string | null }[]; hosts: string[]; configs: string[] }): Promise<void> {
    const timeout = () => AbortSignal.timeout(this.#options.setupTimeoutMs ?? 15 * 60_000);
    await docker(["start", this.container]);
    // Files a run wrote could send a package manager elsewhere; the base commit's versions are used, or none.
    await this.#shell(
      'base="$1"; shift; for path in "$@"; do if git cat-file -e "$base:$path" 2>/dev/null; then mkdir -p "$(dirname "$path")" && git show "$base:$path" > "$path"; else rm -f "$path"; fi; done',
      [change.base, ...change.configs],
    );
    const locked = [
      "d=$(mktemp -d) && : > $d/user && : > $d/global && export npm_config_userconfig=$d/user npm_config_globalconfig=$d/global npm_config_registry=https://registry.npmjs.org/",
      "npm_config_ignore_scripts=true npm_config_audit=false npm_config_fund=false COMPOSER_HOME=$d/composer;",
    ].join(" ");
    await this.control({ hosts: egressHosts(change.hosts) });
    try {
      for (const { fetch } of change.commands) {
        const { exitCode, output } = await this.run(`${locked} ${fetch}`, timeout());
        if (exitCode !== 0) throw new Error(`fetching packages with "${fetch}" exited ${exitCode}: ${output.trim().slice(-2000)}`);
      }
    } finally {
      await this.control({ hosts: [] });
    }
    // Whatever the fetch left running ends here; the build scripts start with no network.
    await this.restart();
    for (const { build } of change.commands) {
      if (!build) continue;
      const { exitCode, output } = await this.run(build, timeout());
      if (exitCode !== 0) throw new Error(`building with "${build}" exited ${exitCode}: ${output.trim().slice(-2000)}`);
    }
    await this.restart();
  }

  async egress(): Promise<{ host: string; allowed: boolean }[]> {
    const log = await tryDocker(["logs", this.names.proxy]);
    return log.stdout.split("\n").flatMap((line) => {
      try {
        const entry = JSON.parse(line) as { kind: string; host?: string; allowed: boolean };
        return entry.kind === "http" || entry.kind === "connect" ? [{ host: entry.host!, allowed: entry.allowed }] : [];
      } catch {
        return [];
      }
    });
  }

  async observe<T>(work: () => Promise<T>): Promise<{ value: T; peakMb: number | null; network: string[] }> {
    // A restarted container starts its memory count again.
    await this.restart();
    const before = (await this.egress()).length;
    const value = await work();
    const read = await this.#exec(["sh", "-c", "cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes 2>/dev/null"]);
    const bytes = Number(read.stdout.trim());
    const network = [...new Set((await this.egress()).slice(before).map((d) => d.host))];
    return { value, peakMb: read.code === 0 && Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes / 1048576) : null, network };
  }

  /**
   * Lets any public host through the proxy while `work` runs. It closes again however `work` ends, and the container
   * restarts, so nothing `work` started keeps running. A step the engine stopped waiting for, by timeout or cancel,
   * still closes before any later command: run() and dispose() wait for the closing.
   */
  async openNetwork<T>(work: () => Promise<T>): Promise<{ value: T; hosts: string[] }> {
    await this.#closing;
    const before = (await this.egress()).length;
    await this.control({ open: true });
    try {
      const value = await work();
      return { value, hosts: [...new Set((await this.egress()).slice(before).filter((d) => d.allowed).map((d) => d.host))] };
    } finally {
      const closing = this.#closing = (async () => {
        await this.control({ open: false });
        await this.restart();
      })();
      await closing;
    }
  }

  async run(command: string, signal: AbortSignal): Promise<CommandResult> {
    await this.#closing;
    signal.throwIfAborted();
    await docker(["start", this.container]);
    const result = await this.#exec(["sh", "-c", 'exec sh -c "$1" 2>&1', "sh", command], { signal });
    return { exitCode: result.code, output: result.stdout + result.stderr };
  }

  /** The services of this run: their containers, and the volume that holds each one's data as setup left it. */
  get #services() {
    return resettable(this.#run.environment.services ?? []).map((service) => ({
      service, name: `${this.names.container}-${service.name}`, snapshot: `${this.names.container}-${service.name}-snapshot`,
    }));
  }

  /** Keeps each service's data as it stands, to put back before every gate command. */
  async #snapshotServices(): Promise<void> {
    for (const { service, name, snapshot } of this.#services) {
      if (!service.data) continue;
      await docker(["volume", "create", ...labels(this.#run.runId), snapshot]);
      await docker(["stop", name]);
      await docker(COPY(this.#run.runId, name, service, snapshot, 'rm -rf /conveyor-snapshot/* /conveyor-snapshot/.[!.]* ; cp -a "$0"/. /conveyor-snapshot/'));
      await docker(["start", name]);
      await waitReady(name, service);
    }
  }

  async resetServices(): Promise<void> {
    for (const { service, name, snapshot } of this.#services) {
      if (service.data) {
        await docker(["stop", name]);
        await docker(COPY(this.#run.runId, name, service, snapshot, 'find "$0" -mindepth 1 -delete; cp -a /conveyor-snapshot/. "$0"/'));
        await docker(["start", name]);
        await waitReady(name, service);
      } else {
        // Nothing says where it keeps its data, so it starts again from its image.
        await docker(["rm", "--force", "--volumes", name]);
        await startService(this.#run.runId, this.names.internal, name, service);
      }
    }
  }

  /** Ends every process in the container, so nothing a step started outlives it. Files stay. */
  async restart(): Promise<void> {
    await docker(["restart", "--time", "0", this.container]);
    if (this.#site) await this.#serve(this.#site);
  }

  /**
   * Loads the snapshot into the site's database and uploads folder, rewrites the stored address and serves the site.
   * Drupal keeps no address in its database, so its site is served without a rewrite, its files in sites/default/files.
   * Each phase streams; its errors name the phase and exit code only, never the snapshot's rows or files.
   */
  async loadSite(load: SiteLoad, signal: AbortSignal): Promise<void> {
    await docker(["start", this.container]);
    this.#site = load;
    await this.#siteFiles();
    const db = load.database;
    const quoted = `\`${db.name.replace(/`/g, "``")}\``;
    const env = { MYSQL_PWD: db.password, SITE_DB_HOST: db.host, SITE_DB_USER: db.user, SITE_DB_NAME: db.name, SITE_DB_SQL: `DROP DATABASE IF EXISTS ${quoted}; CREATE DATABASE ${quoted}` };
    const client = 'mariadb -h "$SITE_DB_HOST" -u "$SITE_DB_USER"';
    await this.#phase("loading the database", ["sh", "-c", `${client} -e "$SITE_DB_SQL" && gunzip -c | ${client} "$SITE_DB_NAME"`], env, createReadStream(join(load.snapshot, "db.sql.gz")), signal);
    const tar = spawn("tar", ["-C", join(load.snapshot, "files"), "-cf", "-", "."], { stdio: ["ignore", "pipe", "ignore"] });
    const packed = new Promise<number>((resolve) => { tar.on("error", () => resolve(127)); tar.on("close", (code) => resolve(code ?? 128)); });
    const [parent, folder] = load.cms === "drupal" ? ["sites/default", "files"] : ["wp-content", "uploads"];
    await this.#phase("copying the uploads", ["sh", "-c", 'cd "$1" && mkdir -p "$2" && cd "$2" && rm -rf "$3" && mkdir "$3" && tar -xf - --no-same-owner -C "$3"', "sh", this.#root(load), parent, folder], {}, tar.stdout, signal);
    const code = await packed;
    if (code !== 0) throw new Error(`loading the site: reading the uploads exited ${code}`);
    if (load.cms !== "drupal") await this.#phase("rewriting the address", ["sh", "-c", `cd "$1" && { [ -f wp-settings.php ] || cd wp; } && sh -c "$2"`, "sh", this.#root(load), rewriteScript()], {}, null, signal);
    await this.#serve(load);
  }

  #root(load: SiteLoad): string {
    return load.docroot === "." ? this.dir : `${this.dir}/${load.docroot}`;
  }

  /** A command in the container that is given a stream, or nothing, and whose output is not kept. */
  async #phase(phase: string, args: string[], env: { [name: string]: string }, input: Readable | null, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const child = execSpawn(this.container, args, env);
    child.stdout.resume();
    child.stderr.resume();
    const kill = () => child.kill("SIGKILL");
    signal.addEventListener("abort", kill, { once: true });
    try {
      const code = await new Promise<number>((resolve) => {
        child.on("error", () => resolve(127));
        child.on("close", (c) => resolve(c ?? 128));
        child.stdin.on("error", () => {});
        if (!input) return void child.stdin.end();
        input.on("error", kill);
        input.pipe(child.stdin);
      });
      signal.throwIfAborted();
      if (code !== 0) throw new Error(`loading the site: ${phase} exited ${code}`);
    } finally {
      signal.removeEventListener("abort", kill);
    }
  }

  /**
   * The run's own wp-config.php or Drupal settings.php, and the site's paths that no commit holds. A tracked config is
   * left out of commits too. Drupal's keeps the tracked settings.php's config sync directory.
   */
  async #siteFiles(): Promise<void> {
    const load = this.#site!;
    const drupal = load.cms === "drupal";
    const file = drupal ? "sites/default/settings.php" : "wp-config.php";
    const config = load.docroot === "." ? file : `${load.docroot}/${file}`;
    const input = drupal ? drupalSettings(load, configSyncOf(await this.#shell('git show "HEAD:$1" 2>/dev/null || true', [config]))) : wpConfig(load);
    await this.#shell([
      'set -e; cfg="$1"; shift; mkdir -p "$(dirname "$cfg")" .git/info; chmod u+w "$(dirname "$cfg")"; [ ! -e "$cfg" ] || chmod u+w "$cfg"; cat > "$cfg"; touch .git/info/exclude',
      'for line in "$@"; do grep -qxF -- "$line" .git/info/exclude || printf \'%s\\n\' "$line" >> .git/info/exclude; done',
      'if git ls-files --error-unmatch -- "$cfg" >/dev/null 2>&1; then git update-index --skip-worktree -- "$cfg"; fi',
    ].join("\n"), [config, ...siteExcludes(load.docroot, load.cms)], { input });
  }

  /** Starts the site's web server and waits until it answers. */
  async #serve(load: SiteLoad): Promise<void> {
    const wait = `n=0; until curl -s -o /dev/null http://127.0.0.1:${SITE_PORT}/; do n=$((n+1)); [ $n -lt 120 ] || exit 1; sleep 0.5; done`;
    const result = await this.#exec(["sh", "-c", `SITE_ROOT="$1" sh -c "$2" >/dev/null 2>&1 && ${wait}`, "sh", this.#root(load), load.serve]);
    if (result.code !== 0) throw new Error(`loading the site: starting the web server exited ${result.code}`);
  }

  async checkpoint(n: number): Promise<string> {
    await this.restart();
    const git_ = "git -c core.hooksPath=/dev/null -c commit.gpgsign=false";
    const commit = (await this.#shell(
      `${git_} add --all && { [ -z "$(git status --porcelain)" ] || ${git_} commit --quiet --no-verify --message "conveyor: step $1"; } ` +
      '&& git update-ref "refs/conveyor/steps/$1" HEAD && git rev-parse HEAD',
      [String(n)],
    )).trim();
    await this.#fetchOut(`refs/conveyor/steps/${n}`, commit);
    return commit;
  }

  /** Brings one ref out as a bundle, which is data: nothing in the run's repository runs here. */
  async #fetchOut(ref: string, commit: string): Promise<void> {
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error("the run's container did not name a commit");
    const base = this.#run.baseCommit;
    // Already here, such as a step that changed nothing: a bundle of no commits cannot be made.
    const known = await git(this.hostRepo, "cat-file", "-e", `${commit}^{commit}`).then(() => true, () => false);
    if (known) return void (await git(this.hostRepo, "update-ref", ref, commit));
    const bundle = join(this.#run.dir, "out.bundle");
    try {
      const made = await this.#exec(["git", "bundle", "create", "--quiet", "-", ref, `^${base}`], { stdoutFile: bundle });
      if (made.code !== 0) throw new Error(`could not bundle ${ref}: ${made.stderr.trim()}`);
      await git(this.hostRepo, "-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags", bundle, `+${ref}:${ref}`);
      if ((await revParse(this.hostRepo, ref)) !== commit) throw new Error(`${ref} did not arrive as the container named it`);
    } finally {
      await rm(bundle, { force: true });
    }
  }

  async reset(ref: string): Promise<void> {
    await docker(["start", this.container]);
    await this.#shell(
      'rm -f .git/index.lock && git -c core.hooksPath=/dev/null checkout --quiet --force --detach "$1" && git clean --quiet --force -d',
      [ref],
    );
    // git clean without -x leaves the excluded uploads, caches and config; the config is written again all the same.
    if (this.#site) await this.#siteFiles();
  }

  openModelRoute(): Promise<ModelRoute> {
    return openRoute(this.names.proxy, this.#options.model, () => this.#drain());
  }

  async #drain(): Promise<Telemetry[]> {
    // Through a file: the answer may be larger than what is kept of a command's output.
    const file = join(this.#run.dir, "telemetry.tmp");
    try {
      await this.control({ drain: true }, file);
      const held = JSON.parse(await readFile(file, "utf8")) as { path: string; type: string; body: string }[];
      return held.map((t) => ({ ...t, body: Buffer.from(t.body, "base64") }));
    } finally {
      await rm(file, { force: true });
    }
  }

  /**
   * Starts the project's app here and photographs its pages in a browser container that shares this container's network.
   * What the app's own commands left, such as a .env, is taken away again: a later gate would judge the change by it.
   */
  async browse(request: BrowseRequest, signal: AbortSignal): Promise<Browsed> {
    await docker(["start", this.container]);
    await this.#shell(KEEP_IGNORED, [], { signal });
    try {
      return await browse({
        runId: this.#run.runId, container: this.container, labels: labels(this.#run.runId), confined,
        run: (command, stop) => this.run(command, stop), spawn: (args) => this.spawn(args), restart: () => this.restart(),
      }, request, signal);
    } finally {
      // Without the signal: a step that was stopped leaves its files too. Tracked files first, so that the same ignore rules list them.
      await this.reset("HEAD");
      await this.#shell(RESTORE_IGNORED);
    }
  }

  /** Photographs the listed pages of the site already running here. No restart and no reset: the site keeps running. */
  async capture(request: CaptureRequest, signal: AbortSignal): Promise<Captured> {
    await docker(["start", this.container]);
    return capture({ runId: this.#run.runId, container: this.container, labels: labels(this.#run.runId), confined }, request, signal);
  }

  spawn(args: string[], env: { [name: string]: string } = {}): ChildProcessWithoutNullStreams {
    return execSpawn(this.container, args, env);
  }

  /** Keeps the proxy's log with the run, then removes everything the run has in Docker. */
  async dispose(): Promise<void> {
    await this.#closing?.catch(() => {});
    const log = await tryDocker(["logs", this.names.proxy]);
    if (log.code === 0 && log.stdout) await appendFile(join(this.#run.dir, "egress.log"), log.stdout);
    await removeRun(this.#run.runId);
    this.#released();
  }
}
