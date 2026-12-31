// Loads factory/ at one git commit, or a plain factory folder by its content id, into plain data. The files are TypeScript and
// run once, here; nothing they export keeps a function. A workflow may also be YAML, which is data and runs no code.
import { createHash, randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { assertPlain, canonical } from "./canonical.ts";
import { git, readBlobs, revParse } from "./git.ts";
import { tempFolder } from "./temp.ts";
import type { AgentDef, Definitions, McpLock, StepDef, Workflow } from "./types.ts";
import { yamlDocuments, yamlWorkflow } from "./yaml-workflow.ts";

const agentOf = (step: StepDef | undefined) => step?.kind === "agent" ? step.agent : step?.kind === "browser" ? step.judge : undefined;

export interface Loaded {
  definitions: Definitions;
  /** Null when loaded from the working files (`dirty`). A plain folder's is its content id, `folder-<sha256>`. */
  commit: string | null;
  /** A plain folder's files by path, which a run saves as the version it used. */
  files?: Map<string, Buffer>;
}

const FOLDER = "folder-";
const VERSION_ID = /^folder-[0-9a-f]{64}$/;
const PARTS = ["projects", "environments", "agents", "workflows", "mcp.ts"];

/** Where the plain folder versions that runs used are kept. `convey clean` never removes them. */
export const versionsFolder = (dataDir: string): string => join(dataDir, "factories");

/** A folder holding the factory's parts at its top, with no factory/ in it. */
export function isPlainFactory(root: string): boolean {
  return !existsSync(join(root, "factory")) && PARTS.some((part) => existsSync(join(root, part)));
}

/** Where the factory's files live: the folder itself when plain, its factory/ otherwise. */
export const factoryFolder = (root: string): string => isPlainFactory(root) ? root : join(root, "factory");

/** A version id short enough to print: `folder-` and 12 hex for a plain folder, 12 hex for a commit. */
export const shortVersion = (id: string): string => id.slice(0, id.startsWith(FOLDER) ? 19 : 12);

/** The files the loader reads, in path order: no dotfiles (.git, .conveyor), node_modules or the top bench/. */
async function readPlain(folder: string): Promise<Map<string, Buffer>> {
  const dir = resolve(folder);
  const files = new Map<string, Buffer>();
  const walk = async (rel: string): Promise<void> => {
    for (const name of (await readdir(rel ? join(dir, rel) : dir)).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      if (name.startsWith(".") || name === "node_modules" || path === "bench") continue;
      const target = resolve(dir, path);
      if (!target.startsWith(dir + sep)) throw new Error(`${path}: outside factory/`);
      const stat = await lstat(target);
      if (stat.isDirectory()) await walk(path);
      else if (stat.isFile()) files.set(path, await readFile(target));
      else throw new Error(`${path}: links and submodules are not allowed in factory/`);
    }
  };
  await walk("");
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The same files give the same id; the prefix keeps it from being taken for a commit. */
export function folderId(files: Map<string, Buffer>): string {
  const hash = createHash("sha256");
  for (const [path, bytes] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(path).update("\0").update(String(bytes.length)).update("\0").update(bytes);
  }
  return FOLDER + hash.digest("hex");
}

/** Keeps a plain folder version a run used, so that it can be loaded again. Written whole, then renamed into place. */
export async function saveVersion(dataDir: string, loaded: Loaded): Promise<void> {
  if (!loaded.files || !loaded.commit) return;
  const target = join(versionsFolder(dataDir), loaded.commit);
  if (existsSync(target)) return;
  const temp = join(versionsFolder(dataDir), `.saving-${loaded.commit}-${randomBytes(4).toString("hex")}`);
  try {
    await writeFiles(temp, loaded.files);
    await rename(temp, target).catch((error) => { if (!existsSync(target)) throw error; });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function writeFiles(dir: string, files: Map<string, Buffer>): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [path, bytes] of files) {
    const target = join(dir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}

/** A saved version, or the current plain folder when `root` is one, whose id starts with `prefix`. */
async function findVersion(root: string | undefined, prefix: string, data?: string): Promise<{ commit: string; files: Map<string, Buffer> }> {
  const ids = new Set(data ? (await readdir(versionsFolder(data)).catch(() => [] as string[])).filter((n) => VERSION_ID.test(n) && n.startsWith(prefix)) : []);
  let current: { commit: string; files: Map<string, Buffer> } | undefined;
  if (root && isPlainFactory(root)) {
    const files = await readPlain(root);
    const id = folderId(files);
    if (id.startsWith(prefix)) ids.add(id), current = { commit: id, files };
  }
  if (ids.size === 0) throw new Error(`no saved factory version ${prefix}`);
  if (ids.size > 1) throw new Error(`factory version ${prefix} is ambiguous`);
  const [id] = [...ids] as [string];
  if (current?.commit === id) return current;
  const files = await readPlain(join(versionsFolder(data!), id));
  if (folderId(files) !== id) throw new Error(`saved factory version ${id} does not match its id`);
  return { commit: id, files };
}

/** A saved plain folder version's id, or a start of one, as against a commit. */
export const isVersionId = (id: string): boolean => id.startsWith(FOLDER);

/** The factory's current version: a plain folder's content id, read without git, or the commit at HEAD. */
export async function factoryVersion(root: string): Promise<string> {
  return isPlainFactory(root) ? folderId(await readPlain(root)) : revParse(root, "HEAD");
}

/** When a saved version was first saved, or null when it is not saved. A saved version is never written again. */
export async function versionSavedAt(dataDir: string, id: string): Promise<number | null> {
  if (!VERSION_ID.test(id)) return null;
  return stat(join(versionsFolder(dataDir), id)).then((s) => s.isDirectory() ? s.mtimeMs : null, () => null);
}

/** The paths, in path order, added, removed or changed between two saved versions (or the current plain folder). */
export async function versionFiles(dataDir: string, a: string, b: string, root?: string): Promise<string[]> {
  const [older, newer] = [(await findVersion(root, a, dataDir)).files, (await findVersion(root, b, dataDir)).files];
  return [...new Set([...older.keys(), ...newer.keys()])].sort()
    .filter((path) => {
      const [x, y] = [older.get(path), newer.get(path)];
      return !x || !y || !x.equals(y);
    });
}

let hooked = false;
function hookKernelImport(): void {
  if (hooked) return;
  hooked = true;
  const url = new URL("./index.ts", import.meta.url).href;
  registerHooks({
    resolve: (specifier, context, next) =>
      specifier === "@conveyor/kernel" || specifier === "@foundry/kernel" ? { url, shortCircuit: true } : next(specifier, context),
  });
}

/**
 * `commit` may name a saved plain folder version (`folder-…`, or a unique start of it), looked up in `data`. A plain
 * folder is read as it is now: `dirty` changes nothing there.
 */
export async function loadDefinitions(root: string, options: { commit?: string; dirty?: boolean; data?: string } = {}): Promise<Loaded> {
  const temp = tempFolder("defs");
  try {
    let commit: string | null = null;
    let files: Map<string, Buffer> | undefined;
    if (options.commit?.startsWith(FOLDER)) {
      ({ commit, files } = await findVersion(root, options.commit, options.data));
    } else if (isPlainFactory(root)) {
      files = await readPlain(root);
      commit = folderId(files);
    } else if (options.dirty) {
      if (!existsSync(join(root, "factory"))) throw new Error(`no factory/ folder in ${root}`);
      await cp(join(root, "factory"), join(temp, "factory"), { recursive: true });
    } else {
      commit = await revParse(root, options.commit ?? "HEAD");
      const listed = await git(root, "ls-tree", "-r", "-z", "--full-tree", commit, "--", "factory");
      const entries = listed.split("\0").filter(Boolean);
      if (!entries.length) throw new Error(`no factory/ folder at commit ${commit.slice(0, 12)} of ${root}`);
      const blobs = await readBlobs(root, entries.map((entry) => entry.split("\t")[0]!.split(" ")[2]!));
      for (const entry of entries) {
        const [meta, path] = entry.split("\t") as [string, string];
        const [mode, type, object] = meta.split(" ") as [string, string, string];
        if (type !== "blob" || mode === "120000") throw new Error(`${path}: links and submodules are not allowed in factory/`);
        const target = resolve(temp, path);
        if (!target.startsWith(temp + sep)) throw new Error(`${path}: outside factory/`);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, blobs.get(object) ?? await git(root, "cat-file", "blob", object));
      }
    }
    if (files) await writeFiles(join(temp, "factory"), files);
    await writeFile(join(temp, "package.json"), '{"type":"module"}');
    return { definitions: await readFactory(join(temp, "factory")), commit, ...(files && { files }) };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function readFactory(factory: string): Promise<Definitions> {
  hookKernelImport();
  const defs: Definitions = { workflows: {}, agents: {}, projects: {}, environments: {}, mcp: {}, lock: null, loadErrors: [] };
  const tables = { workflow: defs.workflows, agent: defs.agents, project: defs.projects, environment: defs.environments, mcp: defs.mcp } as
    Record<string, Record<string, unknown>>;

  const owned: { [project: string]: { [id: string]: Workflow } } = (defs.projectWorkflows = {});
  const modules = (folder: string) => readdir(join(factory, folder)).then((names) => names.filter((n) => /\.(ts|js|mjs)$/.test(n)).sort().map((n) => join(folder, n)));
  const yamlFiles = (folder: string) => readdir(join(factory, folder)).then((names) => names.filter((n) => /\.ya?ml$/.test(n)).sort().map((n) => join(folder, n)));
  const files: string[] = [];
  // A subfolder of workflows/ holds the workflows of the project it is named after, which no other project sees.
  const ownFiles: [project: string, file: string][] = [];
  for (const folder of ["agents", "environments", "projects", "workflows"]) {
    if (!existsSync(join(factory, folder))) continue;
    files.push(...await modules(folder));
  }
  if (existsSync(join(factory, "workflows"))) {
    const folders = (await readdir(join(factory, "workflows"), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    for (const folder of folders) {
      owned[folder] = {};
      for (const file of await modules(join("workflows", folder))) ownFiles.push([folder, file]);
    }
  }
  if (existsSync(join(factory, "mcp.ts"))) files.push("mcp.ts");

  const add = (value: unknown, from: string, own?: string) => {
    if (Array.isArray(value)) return value.forEach((v) => add(v, from, own));
    const type = (value as { type?: unknown })?.type;
    if (typeof type !== "string" || !Object.hasOwn(tables, type)) return;
    if (own !== undefined && type !== "workflow") return void defs.loadErrors.push(`${from}: only workflows belong in a project's workflow folder`);
    const table = own === undefined ? tables[type]! : owned[own]!;
    try {
      assertPlain(value, from);
    } catch (error) {
      return void defs.loadErrors.push((error as Error).message);
    }
    const data = JSON.parse(JSON.stringify(value));
    const id: string = data.id ?? data.name;
    const known = table[id];
    if (known === undefined) table[id] = data;
    else if (canonical(known) !== canonical(data)) defs.loadErrors.push(`${from}: ${type} "${id}" is defined twice`);
  };

  for (const [project, file] of [...files.map((f) => [undefined, f] as const), ...ownFiles]) {
    try {
      const module = await import(pathToFileURL(join(factory, file)).href);
      for (const value of Object.values(module)) add(value, `factory/${file}`, project);
    } catch (error) {
      defs.loadErrors.push(`factory/${file}: ${(error as Error).message}`);
    }
  }
  await readYaml();
  for (const [project, flows] of Object.entries(owned)) {
    for (const id of Object.keys(flows)) {
      if (Object.hasOwn(defs.workflows, id)) defs.loadErrors.push(`workflow "${id}" of project "${project}" has the id of a shared workflow`);
    }
  }

  const prompts = async (agentDef: AgentDef) => {
    const path = resolve(factory, "agents", agentDef.prompt?.file ?? "");
    if (!agentDef.prompt?.file || agentDef.prompt.text !== undefined) return;
    if (!path.startsWith(factory + sep)) return void defs.loadErrors.push(`agent "${agentDef.name}": prompt file is outside factory/`);
    try {
      agentDef.prompt.text = await readFile(path, "utf8");
    } catch {
      defs.loadErrors.push(`agent "${agentDef.name}": prompt file factory/agents/${agentDef.prompt.file} does not exist`);
    }
  };
  for (const agentDef of Object.values(defs.agents)) await prompts(agentDef);
  for (const flow of [...Object.values(defs.workflows), ...Object.values(owned).flatMap((f) => Object.values(f))]) await resolveWorkflow(flow);
  for (const env of Object.values(defs.environments)) {
    if (env.dockerfile === undefined || env.dockerfileText !== undefined) continue;
    const path = resolve(factory, "environments", env.dockerfile);
    if (!path.startsWith(factory + sep)) {
      defs.loadErrors.push(`environment "${env.id}": the Dockerfile is outside factory/`);
      continue;
    }
    try {
      env.dockerfileText = await readFile(path, "utf8");
    } catch {
      defs.loadErrors.push(`environment "${env.id}": factory/environments/${env.dockerfile} does not exist`);
    }
  }

  async function resolveWorkflow(flow: Workflow) {
    for (const step of Object.values(flow.steps ?? {})) {
      const agent = agentOf(step);
      if (!agent) continue;
      await prompts(agent);
      const known = defs.agents[agent.name];
      if (!known) defs.agents[agent.name] = agent;
      else if (canonical(known) !== canonical(agent)) {
        defs.loadErrors.push(`workflow "${flow.id}": agent "${agent.name}" is defined twice`);
      }
    }
  }

  // YAML workflows come after the TypeScript ones; one that extends another is built once its base is there.
  async function readYaml() {
    const pending: { file: string; where: string; own?: string; doc: { id?: unknown; extends?: unknown } }[] = [];
    const folders = existsSync(join(factory, "workflows")) ? [[undefined, "workflows"], ...Object.keys(owned).map((p) => [p, join("workflows", p)])] : [];
    for (const [own, folder] of folders as [string | undefined, string][]) {
      for (const file of await yamlFiles(folder)) {
        try {
          const docs = yamlDocuments(await readFile(join(factory, file), "utf8"));
          docs.forEach((doc, i) => pending.push({ file, own, doc: doc as object, where: `factory/${file}${docs.length > 1 ? `: document ${i + 1}` : ""}` }));
        } catch (error) {
          defs.loadErrors.push(`factory/${file}: ${(error as Error).message}`);
        }
      }
    }
    const agents = { ...defs.agents };
    for (const flow of [...Object.values(defs.workflows), ...Object.values(owned).flatMap((f) => Object.values(f))]) {
      for (const step of Object.values(flow.steps ?? {})) {
        const agent = agentOf(step);
        if (agent?.name && !Object.hasOwn(agents, agent.name)) agents[agent.name] = agent;
      }
    }
    for (let left = pending; left.length;) {
      const next = left.filter(({ file, where, own, doc }) => {
        const find = (id: string) => (own !== undefined && Object.hasOwn(owned[own]!, id) ? owned[own]![id] : undefined) ??
          (Object.hasOwn(defs.workflows, id) ? defs.workflows[id] : undefined);
        if (typeof doc?.extends === "string" && !find(doc.extends)) return true;
        try {
          add(yamlWorkflow(doc, { agents, workflow: find }), `factory/${file}`, own);
        } catch (error) {
          defs.loadErrors.push(`${where}: ${(error as Error).message}`);
        }
        return false;
      });
      if (next.length === left.length) {
        for (const { where, doc } of next) defs.loadErrors.push(`${where}: workflow "${doc.id}" extends unknown workflow "${doc.extends}"`);
      }
      left = next.length === left.length ? [] : next;
    }
  }

  const lock = join(factory, "mcp.lock.json");
  if (existsSync(lock)) {
    try {
      defs.lock = JSON.parse(await readFile(lock, "utf8")) as McpLock;
    } catch (error) {
      defs.loadErrors.push(`factory/mcp.lock.json: ${(error as Error).message}`);
    }
  }
  return defs;
}
