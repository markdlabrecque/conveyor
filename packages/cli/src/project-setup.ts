// `convey project setup`: writes a project file and copies Conveyor's default workflows into the project's own
// workflow folder, as YAML. The project owns its copies; nothing that exists is ever overwritten.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { factoryFolder, isPlainFactory, yamlDocuments } from "@conveyor/kernel";

/** Conveyor's shipped default workflows (factory/workflows/), copied as YAML. */
export const DEFAULTS_DIR = fileURLToPath(new URL("../../../factory/workflows/", import.meta.url));
/** The default, the careful one, then the quick one. */
export const COPIED = ["ticket-to-merge-request.yaml", "careful-development.yaml", "quick-merge-request.yaml"] as const;
export const NOT_COPIED: Record<string, string> = {
  "ticket-to-merge-request-browser": "needs browser settings in the project that setup cannot fill in; it stays Conveyor's shared one",
  "revise-merge-request": "revise runs pick fixed workflow ids, so a project's copy would never run; it stays Conveyor's shared one",
  "revise-merge-request-browser": "revise runs pick fixed workflow ids, so a project's copy would never run; it stays Conveyor's shared one",
};

export interface SetupOptions { root: string; id: string; repo: string; environment?: string; branch?: string }
/** `plain`: the factory is a plain folder, whose files sit at its top and are not committed. */
export interface SetupResult { written: string[]; kept: string[]; skipped: string[]; plain: boolean }

/** One default as the project's copy: its own header, and its ids (and `extends` of copied ids) prefixed with the project's. */
export function projectCopy(text: string, project: string, copiedIds: string[]): string {
  const id = /^id: (\S+)$/m.exec(text)?.[1] ?? "";
  const body = text.replace(/^(#[^\n]*\n)+/, "")
    .replace(/^id: (\S+)$/gm, (_, x: string) => `id: ${project}-${x}`)
    .replace(/^extends: (\S+)$/gm, (line, x: string) => copiedIds.includes(x) ? `extends: ${project}-${x}` : line);
  const copy = `# ${project}'s own copy of Conveyor's default ${id} (convey project setup). The project owns it: edit freely. Spec: docs/workflows-yaml.md\n${body}`;
  yamlDocuments(copy);
  return copy;
}

/** Writes the file unless it exists; true when written. */
async function create(path: string, text: string): Promise<boolean> {
  try {
    await writeFile(path, text, { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export async function setupProject({ root, id, repo, environment = "node-24", branch }: SetupOptions): Promise<SetupResult> {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(id)) throw new Error(`project id "${id}" must be lowercase letters, digits and dashes, starting with a letter`);
  const plain = isPlainFactory(root);
  const top = relative(root, factoryFolder(root));
  const result: SetupResult = { written: [], kept: [], skipped: Object.entries(NOT_COPIED).map(([v, why]) => `${v}: ${why}`), plain };
  const texts = await Promise.all(COPIED.map((file) => readFile(join(DEFAULTS_DIR, file), "utf8")));
  const ids = texts.flatMap((text) => [...text.matchAll(/^id: (\S+)$/gm)].map((m) => m[1]!));
  const copies = texts.map((text) => projectCopy(text, id, ids));
  const folder = join(top, "workflows", id);
  await mkdir(join(root, folder), { recursive: true });
  for (const [i, file] of COPIED.entries()) {
    const path = join(folder, file);
    (await create(join(root, path), copies[i]!) ? result.written : result.kept).push(path);
  }
  const [standard, careful, quick] = ids.map((x) => `${id}-${x}`) as [string, string, string];
  const s = JSON.stringify;
  const projectFile = `import { project } from "@conveyor/kernel";

// Written by \`convey project setup\`. Edit the gates: "npm test" is a placeholder.
// The workflows are this project's own copies, in ${plain ? "" : "factory/"}workflows/${id}/; edit them freely.
export default project(${s(id)}, {
  repo: ${s(repo)},${branch === undefined ? "" : `\n  branch: ${s(branch)},`}
  environment: ${s(environment)},
  gates: [{ name: "test", run: "npm test" }],
  workflow: ${s(standard)},
  workflows: [${s(standard)}, ${s(careful)}, ${s(quick)}],
  labels: { "conveyor:careful": ${s(careful)}, "conveyor:quick": ${s(quick)} },
});
`;
  await mkdir(join(root, top, "projects"), { recursive: true });
  const path = join(top, "projects", `${id}.ts`);
  (await create(join(root, path), projectFile) ? result.written : result.kept).push(path);
  return result;
}
