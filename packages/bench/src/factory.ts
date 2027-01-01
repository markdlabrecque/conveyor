// Where the bench finds its factory parts. A plain factory folder holds only the definitions; the cases, the role suite
// and the review set stay in Conveyor's own checkout, and the versions a run used are saved so they can be loaded again.
// Environments that only bench cases use live in factory/bench/fixtures/environments/ and are added here.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { byEitherName, isPlainFactory, loadDefinitions, saveVersion, type Loaded } from "@conveyor/kernel";

/** The Conveyor checkout this package is part of. */
export const CONVEYOR = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

/** The repository whose factory/bench/ and review set the bench reads: Conveyor's own for a plain factory folder. */
export const benchHome = (factory: string): string => isPlainFactory(factory) ? CONVEYOR : factory;

/** The folder in factory/bench that holds what the cases need and no factory ships, such as their environments. It is not a case. */
export const FIXTURES = "fixtures";

/**
 * The definitions a bench runs: `definitions` is a commit, or a saved plain folder version (`folder-…` or a unique start)
 * looked up in `versions`. With `save`, the plain folder version loaded is kept in `versions`, so results kept under its id
 * can be rerun later.
 */
export async function benchDefinitions(options: { factory: string; definitions?: string; versions?: string; save?: boolean }): Promise<Loaded> {
  const loaded = await loadDefinitions(options.factory, {
    ...(options.definitions && { commit: options.definitions }), ...(options.versions && { data: options.versions }),
  });
  if (options.save && options.versions) await saveVersion(options.versions, loaded);
  // Bench-only environments are read from the working copy, as the cases are, so they are in neither the saved version
  // nor its id. A factory's own environment of the same name wins.
  const fixtures = join(benchHome(options.factory), "factory", "bench", FIXTURES);
  if (existsSync(fixtures)) {
    const extra = (await loadDefinitions(fixtures)).definitions;
    const environments = loaded.definitions.environments;
    for (const [id, env] of Object.entries(extra.environments)) if (!byEitherName(environments, id)) environments[id] = env;
    loaded.definitions.loadErrors.push(...extra.loadErrors);
  }
  return loaded;
}
