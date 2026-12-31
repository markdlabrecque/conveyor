// A service's plain factory folder, reloaded whenever its files change. A version that validates is saved and named
// in <data>/factory-last-good; one that does not leaves the last good version in use, also after a restart.
import { existsSync, readdirSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { factoryVersion, isPlainFactory, loadDefinitions, saveVersion, versionsFolder, type Loaded } from "./load.ts";
import type { Definitions } from "./types.ts";
import { validate } from "./validate.ts";

/** What is wrong with the folder, and the saved version used instead. */
export interface FactoryProblem { errors: string[]; using: string | null; at: number }

export const lastGoodPath = (dataDir: string): string => join(dataDir, "factory-last-good");

/** Whether a service watches `root` as a plain folder: one, or a folder with neither factory/ nor .git, which is a broken one. */
export const watchesFolder = (root: string): boolean => isPlainFactory(root) || (!existsSync(join(root, "factory")) && !existsSync(join(root, ".git")));

export interface LastGoodOptions {
  root: string;
  dataDir: string;
  /** Checks beyond `validate`, such as the live MCP servers against their lock. */
  check?: (definitions: Definitions) => Promise<string[]>;
  /** Called when the problem changes, to null once the folder validates again. */
  onProblem?: (problem: FactoryProblem | null) => void;
}

export class LastGood {
  #options: LastGoodOptions;
  #version: string | undefined;
  #loaded: Loaded | undefined;
  #pending: Promise<Loaded> | undefined;
  #problem: FactoryProblem | null = null;

  constructor(options: LastGoodOptions) {
    this.#options = options;
  }

  problem(): FactoryProblem | null {
    return this.#problem;
  }

  /** The definitions to use now. Throws only when the folder does not validate and no good version was ever saved. */
  current(): Promise<Loaded> {
    return this.#pending ??= this.#refresh().finally(() => void (this.#pending = undefined));
  }

  async #refresh(): Promise<Loaded> {
    const { root } = this.#options;
    let version: string;
    try {
      version = isPlainFactory(root) ? await factoryVersion(root) : existsSync(root) ? `empty ${readdirSync(root).join("/")}` : "missing";
    } catch (error) {
      version = `unreadable ${(error as Error).message}`;
    }
    if (this.#loaded && version === this.#version) return this.#loaded;
    const errors = await this.#errorsOf(root, version);
    const loaded = errors.loaded;
    if (loaded && !errors.list.length) {
      await saveVersion(this.#options.dataDir, loaded);
      const path = lastGoodPath(this.#options.dataDir);
      await writeFile(`${path}.tmp`, loaded.commit!);
      await rename(`${path}.tmp`, path);
      this.#set(null);
      this.#version = version;
      return this.#loaded = loaded;
    }
    const id = (await readFile(lastGoodPath(this.#options.dataDir), "utf8").catch(() => "")).trim();
    if (!id) throw new Error(`the factory folder ${root} does not validate, and there is no last good version:\n${errors.list.join("\n")}`);
    // The saved copy is a plain folder of its own, so the broken one is never read again for it.
    const good = this.#loaded?.commit === id ? this.#loaded : await loadDefinitions(join(versionsFolder(this.#options.dataDir), id));
    if (good.commit !== id) throw new Error(`the last good factory version ${id} does not match its files`);
    this.#set({ errors: errors.list, using: id, at: Date.now() });
    // Not recorded: a failed version is validated again on the next call, as a failed `check` may be only brief.
    this.#version = undefined;
    return this.#loaded = good;
  }

  async #errorsOf(root: string, version: string): Promise<{ list: string[]; loaded?: Loaded }> {
    if (version === "missing") return { list: [`the factory folder ${root} does not exist`] };
    if (version.startsWith("empty ")) return { list: [`the factory folder ${root} holds no factory`] };
    if (version.startsWith("unreadable ")) return { list: [version.slice("unreadable ".length)] };
    try {
      const loaded = await loadDefinitions(root);
      const list = [...validate(loaded.definitions), ...(await this.#options.check?.(loaded.definitions) ?? [])];
      return { list, loaded };
    } catch (error) {
      return { list: [(error as Error).message] };
    }
  }

  #set(problem: FactoryProblem | null): void {
    const same = (this.#problem === null) === (problem === null) && this.#problem?.using === problem?.using && this.#problem?.errors.join("\n") === problem?.errors.join("\n");
    this.#problem = problem && same ? this.#problem : problem;
    if (!same) this.#options.onProblem?.(problem);
  }
}
