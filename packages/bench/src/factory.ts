// Where the bench finds its factory parts. A plain factory folder holds only the definitions; the cases, the role suite
// and the review set stay in Conveyor's own checkout, and the versions a run used are saved so they can be loaded again.
import { fileURLToPath } from "node:url";
import { isPlainFactory, loadDefinitions, saveVersion, type Loaded } from "@conveyor/kernel";

/** The Conveyor checkout this package is part of. */
export const CONVEYOR = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

/** The repository whose factory/bench/ and review set the bench reads: Conveyor's own for a plain factory folder. */
export const benchHome = (factory: string): string => isPlainFactory(factory) ? CONVEYOR : factory;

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
  return loaded;
}
