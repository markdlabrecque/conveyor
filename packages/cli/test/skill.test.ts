// Intent: CNV-127 - installing Conveyor adds a `writing-tickets` skill to the person's coding agent, following the
// version the service runs. Every test uses a scratch home; the real one is never touched.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { uninstall } from "../src/service.ts";
import { claudeLink, installSkill, MARKER, removeSkill, SKILL_FILES, skillFolder } from "../src/skill.ts";
import { write } from "../../kernel/test/support.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const shipped = fileURLToPath(new URL("../../../skills/writing-tickets", import.meta.url));

function setEnv(t: TestContext, values: { [name: string]: string }): void {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** A scratch home, with `~/.claude` when asked. */
function home(claude: boolean): string {
  const dir = join(scratch("skill"), "home");
  mkdirSync(claude ? join(dir, ".claude") : dir, { recursive: true });
  return dir;
}

test("a first start writes the repository's skill with its marker, and links it for Claude Code", () => {
  for (const file of SKILL_FILES) assert.ok(existsSync(join(shipped, file)), `${file} is in skills/writing-tickets`);
  assert.match(readFileSync(join(shipped, "SKILL.md"), "utf8"), /^---\nname: writing-tickets\n/);

  const at = home(true);
  const folder = skillFolder(at);
  assert.equal(installSkill(shipped, at), `skill: ${folder}, linked from ${claudeLink(at)}`);
  for (const file of SKILL_FILES) assert.deepEqual(readFileSync(join(folder, file)), readFileSync(join(shipped, file)), `${file} byte for byte`);
  assert.ok(existsSync(join(folder, MARKER)));
  assert.equal(readlinkSync(claudeLink(at)), folder);
  assert.equal(installSkill(shipped, at), `skill: ${folder}`, "a second start keeps the link");

  const bare = home(false);
  assert.equal(installSkill(shipped, bare), `skill: ${skillFolder(bare)}`);
  assert.ok(!existsSync(join(bare, ".claude")), "no ~/.claude is made");

  const own = home(true);
  write(claudeLink(own), { "SKILL.md": "mine\n" });
  assert.equal(installSkill(shipped, own), `skill: ${skillFolder(own)}`);
  assert.equal(readFileSync(join(claudeLink(own), "SKILL.md"), "utf8"), "mine\n", "a skill already in ~/.claude is left alone");
});

test("a start with a newer skill replaces the three files and keeps the others", () => {
  const at = home(false);
  const folder = skillFolder(at);
  installSkill(shipped, at);
  writeFileSync(join(folder, "notes.md"), "my notes\n");
  const newer = join(scratch("skill"), "newer");
  write(newer, Object.fromEntries(SKILL_FILES.map((file) => [file, `newer ${file}\n`])));
  assert.equal(installSkill(newer, at), `skill: ${folder}`);
  for (const file of SKILL_FILES) assert.equal(readFileSync(join(folder, file), "utf8"), `newer ${file}\n`);
  assert.equal(readFileSync(join(folder, "notes.md"), "utf8"), "my notes\n");
  assert.ok(!existsSync(join(folder, "SKILL.md.new")));
});

test("uninstall removes what Conveyor wrote and keeps the rest", async (t) => {
  const base = scratch("skill-uninstall");
  const bin = join(base, "bin");
  write(bin, { systemctl: "#!/bin/sh\nexit 0\n" });
  chmodSync(join(bin, "systemctl"), 0o755);
  const at = join(base, "home");
  mkdirSync(join(at, ".claude"), { recursive: true });
  setEnv(t, { HOME: at, PATH: `${bin}${delimiter}${process.env.PATH}`, XDG_CONFIG_HOME: join(base, "config"), XDG_DATA_HOME: join(base, "share") });

  const folder = skillFolder(at);
  installSkill(shipped, at);
  const lines = await uninstall("conveyor", join(base, "credentials"), false, join(base, "data"));
  assert.ok(lines.includes(`removed the writing-tickets skill from ${folder}`), lines.join("\n"));
  assert.ok(!existsSync(folder), "an empty folder goes too");
  assert.ok(!lstatSync(claudeLink(at), { throwIfNoEntry: false }), "the link to it goes");

  installSkill(shipped, at);
  writeFileSync(join(folder, "notes.md"), "my notes\n");
  const elsewhere = join(base, "elsewhere");
  mkdirSync(elsewhere);
  // A link a person pointed elsewhere.
  const link = claudeLink(at);
  rmSync(link);
  symlinkSync(elsewhere, link);
  await uninstall("conveyor", join(base, "credentials"), false, join(base, "data"));
  for (const file of [...SKILL_FILES, MARKER]) assert.ok(!existsSync(join(folder, file)), `${file} is removed`);
  assert.equal(readFileSync(join(folder, "notes.md"), "utf8"), "my notes\n");
  assert.equal(readlinkSync(link), elsewhere, "a link that points elsewhere is kept");

  assert.equal(removeSkill(at), null, "a folder without the marker is not Conveyor's");
  const named = await uninstall("other-name", join(base, "credentials"), false, join(base, "data"));
  assert.ok(!named.some((line) => line.includes("writing-tickets")), "only the default service owns the skill");
});

test("a hand-written folder is left as it is, with no link", () => {
  const at = home(true);
  const folder = skillFolder(at);
  write(folder, { "SKILL.md": "my own skill\n" });
  assert.equal(installSkill(shipped, at), `skill: ${folder} is not Conveyor's, so it is left as it is`);
  assert.equal(readFileSync(join(folder, "SKILL.md"), "utf8"), "my own skill\n");
  assert.ok(!existsSync(join(folder, "GITHUB.md")) && !existsSync(join(folder, MARKER)));
  assert.ok(!lstatSync(claudeLink(at), { throwIfNoEntry: false }));
});

test("a symlink at the folder is left as it is, with no link", () => {
  const at = home(true);
  const target = join(at, "my-skill");
  write(target, { "SKILL.md": "linked skill\n", [MARKER]: "" });
  mkdirSync(join(at, ".agents", "skills"), { recursive: true });
  symlinkSync(target, skillFolder(at));
  assert.equal(installSkill(shipped, at), `skill: ${skillFolder(at)} is a link, so it is left as it is`);
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), "linked skill\n");
  assert.ok(!existsSync(join(target, "GITHUB.md")));
  assert.ok(!lstatSync(claudeLink(at), { throwIfNoEntry: false }));
  assert.equal(removeSkill(at), null, "uninstall leaves a link too");
  assert.ok(existsSync(join(target, "SKILL.md")));
});

test("a skill that cannot be written is said in one line and throws nothing", () => {
  const at = home(false);
  writeFileSync(join(at, ".agents"), "a file, not a folder\n");
  assert.match(installSkill(shipped, at), /^skill: .* could not be written \(.+\)$/);

  const other = home(false);
  assert.match(installSkill(join(other, "no-such-folder"), other), /could not be written/);
});
