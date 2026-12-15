// The sample project with this repository's own factory/, made on disk with real git.
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { parseTicket, type Ticket } from "@foundry/kernel";
import { sample } from "../../../examples/setup.mjs";
import { commitAll, git, write } from "../../kernel/test/support.ts";

export { commitAll, git, write };

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

export const ticket = (name: "slug-spaces" | "impossible"): Ticket =>
  parseTicket(JSON.parse(readFileSync(join(ROOT, "examples/tickets", `${name}.json`), "utf8")));

export function box(): { base: string; factory: string; data: string; repo: string; forge: string } {
  const base = mkdtempSync(join(tmpdir(), "foundry-ticket-"));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const factory = join(base, "factory-repo");
  const data = join(base, "data");
  mkdirSync(data);
  const example = join(factory, ".foundry/example");
  mkdirSync(example, { recursive: true });
  cpSync(join(ROOT, "factory"), join(factory, "factory"), { recursive: true });
  write(factory, { ".gitignore": ".foundry/\n" });
  git(factory, "init", "--quiet", "--initial-branch=main");
  commitAll(factory, "chore: add the factory");
  return { base, factory, data, ...sample(example) };
}

export const FIXED = `/** A title as it appears in a web address. */
export function slug(title) {
  return title.toLowerCase().trim().replace(/\\s+/g, "-");
}
`;
export const BROKEN = `export const slug = (title) => title;\n`;
