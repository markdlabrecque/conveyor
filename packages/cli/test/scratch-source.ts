// A scratch checkout of this repository's files as they are now (committed or not),
// so a journey can install, change and break "the source" without touching the real one.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { commitAll, git } from "../../kernel/test/support.ts";

const REPOSITORY = fileURLToPath(new URL("../../..", import.meta.url));

export function scratchSource(): { dir: string; change(path: string, edit: (text: string) => string, message: string): string } {
  const dir = mkdtempSync(join(tmpdir(), "foundry-source-"));
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: REPOSITORY, encoding: "utf8" }).split("\0").filter(Boolean);
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    copyFileSync(join(REPOSITORY, file), join(dir, file));
  }
  git(dir, "init", "--quiet", "--initial-branch=main");
  commitAll(dir, "chore: scratch copy");
  return {
    dir,
    change(path, edit, message) {
      writeFileSync(join(dir, path), edit(readFileSync(join(dir, path), "utf8")));
      return commitAll(dir, message);
    },
  };
}
