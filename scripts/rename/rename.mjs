#!/usr/bin/env node
// Renames Foundry to Conveyor, and the installed command to convey, in a clean checkout from before the rename:
//
//   node scripts/rename/rename.mjs && npm ci && npm run typecheck
//
// Before the rename, the only mentions of the new name are in code that accepts it beside the old one. So the two
// names are swapped, not replaced: every old name becomes the new one, and that code goes on accepting both, now
// preferring the new. What a swap gets wrong is listed in exceptions.mjs. It needs the Tauri CLI, for the icons.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { KEPT, KEPT_IN, REWRITES, UNTOUCHED } from "./exceptions.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 26 });
process.chdir(git("rev-parse", "--show-toplevel").trim());

if (!existsSync("packages/cli/src/foundry.ts")) throw new Error("this tree is renamed already: run on a checkout from before the rename, or a second run would swap the names back");
if (git("status", "--porcelain").trim()) throw new Error("commit or remove the changes first: the script rewrites files in place");

// The command is convey, so what a person types is renamed to that and not to the product's name.
const SUBCOMMANDS = "validate|mcp|run|replay|stats|export|serve|bench|project|status|clean|service|github|tickets|gate|cancel|retry|approve|revise|reject|<command>|--";
const COMMANDS = [
  // A comment command: /foundry approve. Not a path, which has something before or after the word.
  [/(?<=\\n|(?<![\w.\-$}~]|[\w.\-$}~]\\))\/foundry(?![\w\-/.:$]|\\[/.])/g, "/convey"],
  // The command line, also as an npm script.
  [/\bnpm run foundry\b/g, "npm run convey"],
  [new RegExp(`(?<![\\w./\\-@:])foundry(?= +(?:${SUBCOMMANDS})(?![\\w-]))`, "g"), "convey"],
  // The npm script's and the package's name for the program file.
  [/"foundry"(?=:\s*"[^"]*foundry\.ts")/g, '"convey"'],
];

const PAIRS = { foundry: "conveyor", Foundry: "Conveyor", FOUNDRY: "CONVEYOR", FND: "CNV", fnd: "cnv" };
const BOTH = Object.fromEntries(Object.entries(PAIRS).flatMap(([a, b]) => [[a, b], [b, a]]));
// FND and CNV are the ticket prefixes worked out from the two names.
const NAMES = /foundry|Foundry|FOUNDRY|conveyor|Conveyor|CONVEYOR|\bFND\b|\bCNV\b|\bfnd(?=-\d)|\bcnv(?=-\d)/g;
const swap = (text) => text.replace(NAMES, (found) => BOTH[found]);

const used = new Set();
/** The text with `kept` taken out while `change` runs, so that nothing touches it. */
function keeping(text, kept, change) {
  const held = [];
  for (const literal of kept) {
    if (!text.includes(literal)) continue;
    used.add(literal);
    text = text.split(literal).join(`\u0001${held.push(literal) - 1}\u0001`);
  }
  return change(text).replace(/\u0001(\d+)\u0001/g, (_, i) => held[Number(i)]);
}

function renamed(path, text) {
  let out = keeping(text, [...KEPT, ...(KEPT_IN[path] ?? [])], (held) => {
    // A test of what is read under the old name: its new command word is the old one afterwards, and the other way round.
    if (path.endsWith("/renamed.test.ts")) held = held.replace(/\/(convey|foundry)(?![\w\-/.:])/g, (_, word) => (word === "convey" ? "/conveyor" : "/convey"));
    else for (const [pattern, to] of COMMANDS) held = held.replace(pattern, to);
    return swap(held);
  });
  for (const [from, to] of REWRITES[path] ?? []) {
    if (!out.includes(from)) throw new Error(`${path}: nothing reads ${JSON.stringify(from)} to rewrite`);
    out = out.split(from).join(to);
  }
  return out;
}

const tracked = git("ls-files", "-z").split("\0").filter(Boolean);
const changed = tracked.filter((path) => !UNTOUCHED.some((pattern) => pattern.test(path)));
for (const pattern of UNTOUCHED) if (!tracked.some((path) => pattern.test(path))) throw new Error(`no file matches ${pattern}: the list of untouched paths is behind`);
for (const path of Object.keys(REWRITES)) if (!tracked.some((p) => swap(p) === path)) throw new Error(`rewrites name ${path}, which the rename does not make`);

const moves = [];
for (const path of changed) {
  const bytes = readFileSync(path);
  const to = swap(path);
  if (to !== path) moves.push([path, to]);
  if (bytes.includes(0)) continue;
  const text = bytes.toString("utf8");
  const out = renamed(to, text);
  if (out !== text) writeFileSync(path, out);
}
for (const [from, to] of moves) {
  if (existsSync(to)) throw new Error(`${to} is there already, so ${from} cannot move to it`);
  mkdirSync(dirname(to), { recursive: true });
  git("mv", "--force", from, to);
}
for (const literal of [...KEPT, ...Object.values(KEPT_IN).flat()]) {
  if (!used.has(literal)) throw new Error(`nothing holds ${JSON.stringify(literal)} any more: the list of exceptions is behind`);
}

// The mark: two chevrons in the place of the F, as filled outlines so that the pages' styles fill them unchanged.
const F = "M356 272h340v112H484v96h180v108H484v164H356z";
const CHEVRONS = "M352.8 255.2 609.5 512 352.8 768.8 279.2 695.2 462.5 512 279.2 328.8zM572.8 255.2 829.5 512 572.8 768.8 499.2 695.2 682.5 512 499.2 328.8z";
for (const path of ["desktop/icon.svg", "desktop/ui/index.html", "packages/web/page/index.html"]) {
  const text = readFileSync(path, "utf8");
  if (!text.includes(F)) throw new Error(`${path} does not draw the F any more`);
  writeFileSync(path, text.replace(F, CHEVRONS));
}
const made = mkdtempSync(join(tmpdir(), "icons-"));
try {
  execFileSync("cargo", ["tauri", "icon", "desktop/icon.svg", "--output", made], { stdio: "inherit" });
  for (const file of ["32x32.png", "128x128.png", "128x128@2x.png", "icon.icns", "icon.png"]) copyFileSync(join(made, file), join("desktop/src-tauri/icons", file));
} finally {
  rmSync(made, { recursive: true, force: true });
}
// Cargo lists packages by name, so the renamed one moves; sorting here needs neither cargo's cache nor the network.
const LOCK = "desktop/src-tauri/Cargo.lock";
const [header, ...packages] = readFileSync(LOCK, "utf8").trimEnd().split("\n\n[[package]]\n");
const nameOf = (block) => /^name = "(.*)"/.exec(block)[1];
packages.sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0));
writeFileSync(LOCK, [header, ...packages].join("\n\n[[package]]\n") + "\n");
git("add", "--all");
console.log(`renamed: ${git("diff", "--cached", "--shortstat").trim()}, ${moves.length} files moved`);
