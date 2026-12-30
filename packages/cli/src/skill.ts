// The `writing-tickets` skill, which the default service writes into the person's coding agent at each start,
// from the version it runs. A folder Conveyor did not write, or a link, is left as it is.
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const SKILL_FILES = ["SKILL.md", "GITHUB.md", "GITLAB.md"] as const;
export const MARKER = ".written-by-conveyor";
const MARKER_TEXT = "Conveyor's service writes this folder at each start: SKILL.md, GITHUB.md and GITLAB.md are replaced. To keep your own, move this folder aside and put yours in its place.\n";

export const skillFolder = (home: string = homedir()) => join(home, ".agents", "skills", "writing-tickets");
export const claudeLink = (home: string = homedir()) => join(home, ".claude", "skills", "writing-tickets");

const lstat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Writes the skill from `from` and says, in one line, what it did. Never throws: the service goes on whatever happens. */
export function installSkill(from: string, home: string = homedir()): string {
  const folder = skillFolder(home);
  try {
    const there = lstat(folder);
    if (there?.isSymbolicLink()) return `skill: ${folder} is a link, so it is left as it is`;
    if (there && !lstat(join(folder, MARKER))) return `skill: ${folder} is not Conveyor's, so it is left as it is`;
    mkdirSync(folder, { recursive: true });
    for (const file of SKILL_FILES) {
      const text = readFileSync(join(from, file));
      writeFileSync(join(folder, `${file}.new`), text);
      renameSync(join(folder, `${file}.new`), join(folder, file));
    }
    writeFileSync(join(folder, MARKER), MARKER_TEXT);
    const link = claudeLink(home);
    if (lstat(join(home, ".claude")) && !lstat(link)) {
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(folder, link);
      return `skill: ${folder}, linked from ${link}`;
    }
    return `skill: ${folder}`;
  } catch (error) {
    return `skill: ${folder} could not be written (${(error as Error).message})`;
  }
}

/** Removes what installSkill wrote, and the ~/.claude link when it points there. Null when there was nothing of Conveyor's. */
export function removeSkill(home: string = homedir()): string | null {
  const folder = skillFolder(home);
  try {
    const there = lstat(folder);
    if (!there || there.isSymbolicLink() || !lstat(join(folder, MARKER))) return null;
    for (const file of [...SKILL_FILES, MARKER]) rmSync(join(folder, file), { force: true });
    if (readdirSync(folder).length === 0) rmdirSync(folder);
    const link = claudeLink(home);
    if (lstat(link)?.isSymbolicLink() && resolve(dirname(link), readlinkSync(link)) === folder) rmSync(link);
    return `removed the writing-tickets skill from ${folder}`;
  } catch (error) {
    return `skill: ${folder} could not be removed (${(error as Error).message})`;
  }
}
