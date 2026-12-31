// Rules checked by code: the run's own diff, base commit to checkpoint, read by git on
// this computer. No model is asked and nothing from the tree is run. A finding names
// its rule, the file and the reason, and never the text that triggered it.
import { posix } from "node:path";
import { git, mergeTree } from "./git.ts";
import type { Json, RuleMode, RuleName, RuleSettings, Schema, Ticket } from "./types.ts";

export const RULES: readonly RuleName[] = ["protected-path", "change-size", "deleted-test", "binary-or-large", "secret"];
export const MODES: readonly RuleMode[] = ["block", "warn", "off"];

/** CI files, deploy scripts, agent instructions and licence files. A project adds its own. */
export const DEFAULT_PROTECTED = [
  ".github/**", ".gitlab-ci.yml", ".gitlab/**", ".circleci/**", ".buildkite/**", ".travis.yml", "azure-pipelines.yml",
  "bitbucket-pipelines.yml", "Jenkinsfile",
  "deploy/**", "deployment/**", "deploy.*", "deploy-*", "deploy_*",
  "AGENTS.md", "CLAUDE.md",
  "LICENSE*", "LICENCE*", "COPYING*", "UNLICENSE*",
];
export const DEFAULT_LIMITS = { maxFiles: 30, maxLines: 1000, maxFileBytes: 1_000_000 };

/** The rule modes of a vendor delivery: thousands of vendor files change, so only a likely secret is said, as a warning. */
export const VENDOR_MODES: { readonly [rule in RuleName]: RuleMode } = {
  "protected-path": "off", "change-size": "off", "deleted-test": "off", "binary-or-large": "off", secret: "warn",
};

/** A project's rule settings as a vendor delivery is checked by them. */
export function vendorRules(settings: RuleSettings): RuleSettings {
  return { ...settings, modes: { ...settings.modes, ...VENDOR_MODES } };
}

/** The most one change may hold, when the project blocks a larger one; null when it only warns or does not look. */
export function changeLimits(settings: RuleSettings): ChangeLimits | null {
  if (modeOf(settings, "change-size") !== "block") return null;
  return { maxFiles: settings.maxFiles ?? DEFAULT_LIMITS.maxFiles, maxLines: settings.maxLines ?? DEFAULT_LIMITS.maxLines };
}
export interface ChangeLimits { maxFiles: number; maxLines: number }

/** What a change holds: its files, a rename as two, and its added plus removed lines. */
export interface ChangeSize { files: number; lines: number }

/** Measured as `git diff --no-renames --shortstat` counts. Against the target branch a change holds, that branch's own lines are on both sides and do not count. */
export async function changeSize(repository: string, from: string, to: string): Promise<ChangeSize> {
  const text = await git(repository, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--numstat", "-z", from, to, "--");
  const rows = text.split("\0").filter(Boolean).map((row) => row.split("\t"));
  // A binary file has no lines: git writes "-".
  return { files: rows.length, lines: rows.reduce((n, [added, removed]) => n + (Number(added) || 0) + (Number(removed) || 0), 0) };
}

/** The target branch's commit a revised change request is measured against: the newest one, which it holds or merges in. */
export const targetOf = (revise: Ticket["revise"]): string | undefined => revise?.merge ?? revise?.originalBase;

/**
 * What a change request held before its revision did anything: measured with the newest target branch merged in where git
 * does that by itself, and as its branch stood where the two conflict, since the conflict markers are nobody's lines.
 */
export async function sizeBefore(repository: string, base: string, target: string, merged?: string): Promise<ChangeSize> {
  const merge = merged ? await mergeTree(repository, base, merged) : null;
  if (!merge || merge.clean) return changeSize(repository, target, merge?.tree ?? base);
  return changeSize(repository, (await git(repository, "merge-base", base, target)).trim(), base);
}

/** What a person is told of a change request over its project's limit; null when it is within it, or the project does not look. */
export function oversize(settings: RuleSettings, size: ChangeSize): string | null {
  if (modeOf(settings, "change-size") === "off") return null;
  const { maxFiles, maxLines } = { ...DEFAULT_LIMITS, ...settings };
  if (size.files <= maxFiles && size.lines <= maxLines) return null;
  return `The whole change request holds ${size.lines} changed lines in ${size.files} files, over the project's limit of ${maxLines} lines in ${maxFiles} files.`;
}

/**
 * What an agent says when the whole work cannot fit in the project's change-size limit. An agent whose result may hold
 * it, as `too_big`, is told the limit; when its numbers are over that limit the run ends there, needing a person.
 */
export const TooBig: Schema = {
  type: "object", required: ["files", "lines", "why"], additionalProperties: false,
  description: "Leave out unless Conveyor gave a size limit and the whole work cannot fit in it.",
  properties: {
    files: { type: "integer", description: "Files the whole change would touch." },
    lines: { type: "integer", description: "Added plus removed lines of the whole change, tests included." },
    why: { type: "string", description: "Which parts take the room, and how the work could be split into smaller tickets." },
  },
};

/** The sentence a person reads when an agent's own numbers for the whole work are over the limit; null when they are not. */
export function tooBig(output: Json, limits: ChangeLimits | null | undefined): string | null {
  const said = (output as { too_big?: { files?: Json; lines?: Json; why?: Json } | null } | null)?.too_big;
  if (!limits || typeof said?.files !== "number" || typeof said.lines !== "number") return null;
  if (said.files <= limits.maxFiles && said.lines <= limits.maxLines) return null;
  return `about ${said.lines} lines in ${said.files} files, and one change may hold ${limits.maxLines} lines in ${limits.maxFiles} files. ${redact(String(said.why ?? "")).replace(/\s+/g, " ").trim().slice(0, 600)}`.trim();
}

export interface Finding { rule: RuleName; mode: "block" | "warn"; path: string; reason: string; line?: number; /** The path whose allowing lifts a protected-path block, when it is not `path` (a symlink's target). */ allow?: string }
export interface RuleResult { blocked: RuleName[]; findings: Finding[] }
/** What a step is given: the project's settings and the paths a person's plan approval named. */
export interface RuleInput { settings: RuleSettings; allowed: string[] }

const normal = (path: string) => path.normalize("NFKC").toLowerCase().replace(/^(\.\/)+/, "");

function glob(pattern: string): RegExp {
  const p = normal(pattern);
  const body = p.replace(/\/\*\*$/, "/").replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  // A pattern with no slash names a file at any depth; one ending in a slash names a folder.
  if (!p.includes("/")) return new RegExp(`(^|/)${body}$`);
  return new RegExp(`^${body}${body.endsWith("/") ? "" : "$"}`);
}

const TEST_FILE = [
  /(^|\/)(tests?|__tests__|specs?)\//i, /\.(test|spec)\.[a-z0-9]+$/i, /(^|\/)test_[^/]+\.py$/i,
  /_test\.(go|py|rb|exs?|rs)$/i, /Tests?\.(java|kt|cs)$/, /_spec\.rb$/i,
];

const SECRETS: { kind: string; pattern: RegExp }[] = [
  { kind: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "private key", pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { kind: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/ },
  { kind: "Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "API key", pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { kind: "Stripe key", pattern: /\b[sr]k_live_[A-Za-z0-9]{16,}/ },
  { kind: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "credential assignment", pattern: /(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key)["']?\s*[:=]\s*["'](?![^"']*(?:example|placeholder|changeme|your|xxx|\$\{))[A-Za-z0-9+/_=.-]{20,}["']/i },
];

/** The text with every likely secret in it replaced, for what an agent or a journal is shown. */
export function redact(text: string): string {
  let out = text;
  for (const { kind, pattern } of SECRETS) out = out.replace(new RegExp(pattern.source, `${pattern.flags}g`), `[redacted ${kind}]`);
  return out;
}

/** Whether a path is named by any of the patterns, by the matcher the rules use. */
export function matchesPaths(patterns: readonly string[], path: string): boolean {
  const target = normal(path);
  return patterns.some((pattern) => glob(pattern).test(target));
}

const patternsOf = (settings: RuleSettings) => [...DEFAULT_PROTECTED, ...(settings.protectedPaths ?? [])].map(glob);

/** A path as a plan lists it: without the backticks or the note a planner may put after it. */
const listed = (file: string): string => file.replace(/`/g, "").trim().split(/\s+[-–—(:]/)[0]!.trim();

/**
 * The files of a plan that are protected paths, as the plan lists them, by the same matcher the rule uses. Code decides,
 * never a model. A project that turns the rule off has none.
 */
export function protectedFiles(settings: RuleSettings, files: readonly string[]): string[] {
  if (settings.modes?.["protected-path"] === "off") return [];
  const patterns = patternsOf(settings);
  return [...new Set(files.map(listed).filter((f) => f && patterns.some((p) => p.test(normal(f)))))];
}

const modeOf = (settings: RuleSettings, rule: RuleName): RuleMode => settings.modes?.[rule] ?? "block";

/** The paths a person's plan approval named: `allow: path, path` lines in the approval's comment. */
export function allowedPaths(comments: string[]): string[] {
  return comments.flatMap((comment) => [...comment.matchAll(/^\s*allow(?:-path)?\s*:\s*(.+)$/gim)]
    .flatMap((m) => m[1]!.split(",").map((p) => p.trim()).filter(Boolean)));
}

interface Entry { status: string; oldMode: string; newMode: string; newSha: string; path: string }

function parseRaw(text: string): Entry[] {
  const parts = text.split("\0");
  const entries: Entry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (\w)/.exec(parts[i]!);
    if (m) entries.push({ oldMode: m[1]!, newMode: m[2]!, newSha: m[4]!, status: m[5]!, path: parts[i + 1]! });
  }
  return entries;
}

/**
 * `merged` is a commit the run merged into its base. What git merged by itself is then not the run's change, so the
 * diff starts from that, and a conflict resolved by keeping one side's file as it was is no change either: both sides
 * are already in the project or in the change request. Everything else in the merge is the run's own.
 *
 * `target` is set for a revision: the target branch's commit its change request holds. The size is then that of the whole
 * change request, earlier commits included. One already over the limit that the revision did not make larger only warns:
 * the revision did not take it there, and could otherwise never be made.
 */
export async function evaluate(repository: string, base: string, head: string, input: RuleInput, merged?: string, target: string | undefined = merged): Promise<RuleResult> {
  const { settings } = input;
  const limits = { ...DEFAULT_LIMITS, ...settings };
  const findings: Finding[] = [];
  const add = (rule: RuleName, path: string, reason: string, line?: number, mode: "block" | "warn" = modeOf(settings, rule) as "block" | "warn") =>
    findings.push({ rule, mode, path, reason, ...(line !== undefined && { line }) });
  const merge = merged ? await mergeTree(repository, base, merged) : null;
  const from = merge?.tree ?? base;
  const diff = (args: string[], paths: string[] = []) =>
    git(repository, "-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", ...args, from, head, "--", ...paths);

  // A rename is read as the old path deleted and the new one added, so each is held to the rules.
  const all = parseRaw(await diff(["--raw", "-z", "--no-abbrev"]));
  const kept = new Set<string>();
  for (const path of merge?.conflicted ?? []) {
    const file = (commit: string) => git(repository, "ls-tree", "-z", commit, "--", `:(literal)${path}`);
    const now = await file(head);
    if (now === (await file(base)) || now === (await file(merged!))) kept.add(path);
  }
  const entries = all.filter((e) => !kept.has(e.path));
  const counts = new Map<string, [number | null, number | null]>();
  for (const row of (await diff(["--numstat", "-z"])).split("\0")) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(row);
    if (m && !kept.has(m[3]!)) counts.set(m[3]!, [m[1] === "-" ? null : Number(m[1]), m[2] === "-" ? null : Number(m[2])]);
  }

  if (modeOf(settings, "protected-path") !== "off") {
    const patterns = patternsOf(settings);
    const protectedPath = (path: string) => patterns.some((p) => p.test(normal(path)));
    const allowed = input.allowed.map(normal);
    const permitted = (path: string) => allowed.some((a) => (a.endsWith("/") ? normal(path).startsWith(a) : normal(path) === a));
    const flag = (changed: string, protectedAt: string, reason: string) => {
      if (permitted(protectedAt)) add("protected-path", changed, `${reason}, allowed by the approved plan`, undefined, "warn");
      else {
        add("protected-path", changed, reason);
        if (protectedAt !== changed) findings.at(-1)!.allow = protectedAt;
      }
    };
    for (const e of entries) {
      if (protectedPath(e.path)) flag(e.path, e.path, "protected path");
      if (e.newMode === "120000" && e.status !== "D") {
        const target = (await git(repository, "cat-file", "blob", e.newSha)).replace(/\n$/, "");
        const resolved = posix.normalize(target.startsWith("/") ? target : posix.join(posix.dirname(e.path), target));
        if (resolved.startsWith("..") || target.startsWith("/")) flag(e.path, e.path, "symlink that points outside the repository");
        else if (protectedPath(resolved) || protectedPath(`${resolved}/x`)) flag(e.path, resolved, `symlink to protected path ${resolved}`);
      }
    }
  }

  if (modeOf(settings, "change-size") !== "off") {
    const size = target ? await changeSize(repository, target, head)
      : { files: entries.length, lines: [...counts.values()].reduce((n, [a, d]) => n + (a ?? 0) + (d ?? 0), 0) };
    const before = target ? await sizeBefore(repository, base, target, merged) : null;
    for (const [what, max] of [["files", limits.maxFiles], ["lines", limits.maxLines]] as const) {
      if (size[what] <= max) continue;
      if (!before) add("change-size", "(whole change)", `${size[what]} ${what} changed, over the limit of ${max}`);
      else {
        add("change-size", "(whole change)", `The whole change request would hold ${size[what]} changed ${what}, over the limit of ${max}; it held ${before[what]} before this revision`,
          undefined, size[what] > before[what] ? undefined : "warn");
      }
    }
  }

  if (modeOf(settings, "deleted-test") !== "off") {
    for (const e of entries) if (e.status === "D" && TEST_FILE.some((t) => t.test(e.path))) add("deleted-test", e.path, "test file deleted");
  }

  const live = entries.filter((e) => e.status !== "D" && e.newMode !== "120000" && e.newMode !== "160000");
  if (modeOf(settings, "binary-or-large") !== "off") {
    for (const e of live) {
      if (counts.get(e.path)?.[0] === null) add("binary-or-large", e.path, "binary file");
      else if (Number((await git(repository, "cat-file", "-s", e.newSha)).trim()) > limits.maxFileBytes) {
        add("binary-or-large", e.path, `file over ${limits.maxFileBytes} bytes`);
      }
    }
  }

  if (modeOf(settings, "secret") !== "off") {
    for (const e of live.filter((x) => counts.get(x.path)?.[0] !== null).slice(0, 500)) {
      const patch = await diff(["-U0"], [`:(literal)${e.path}`]);
      let line = 0;
      for (const text of patch.split("\n")) {
        const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
        if (hunk) line = Number(hunk[1]);
        else if (text.startsWith("+") && !text.startsWith("+++")) {
          const hit = SECRETS.find((s) => s.pattern.test(text));
          // The kind and the place, never the text.
          if (hit) add("secret", e.path, `likely ${hit.kind}`, line);
          line++;
        }
      }
    }
  }

  return { blocked: RULES.filter((r) => findings.some((f) => f.rule === r && f.mode === "block")), findings };
}

export const asJson = (result: RuleResult): Json => result as unknown as Json;
