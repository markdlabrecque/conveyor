// A factory repository and its two target repositories, made on disk with real git.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../cli/src/foundry.ts", import.meta.url));

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Sam Field", GIT_AUTHOR_EMAIL: "sam@example.com", GIT_COMMITTER_NAME: "Sam Field", GIT_COMMITTER_EMAIL: "sam@example.com" },
  }).trim();
}

export function write(root: string, files: { [path: string]: string }): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export function commitAll(dir: string, message: string): string {
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", message);
  return git(dir, "rev-parse", "HEAD");
}

const SLUG = `export const slug = (title) => title.toLowerCase().replaceAll(" ", "-");\n`;
export const SLUG_FIXED = `export const slug = (title) => title.toLowerCase().trim().replace(/\\s+/g, "-");\n`;
export const SLUG_BROKEN = `export const slug = (title) => title;\n`;
const SLUG_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { slug } from "./slug.js";

test("a title becomes a slug", () => assert.equal(slug("Release Notes"), "release-notes"));
`;

/** The environment for a foundry process. The kernel's steps run here; the sandbox has its own journeys. */
export const clean = (): NodeJS.ProcessEnv => ({ ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "", FOUNDRY_EXECUTOR: "local" });

export interface Sandbox {
  base: string;
  factory: string;
  data: string;
  /** Changes what the implement and repair steps of the command workflows do. */
  scripts(change: string, repair?: string): void;
  cli(args: string[], env?: NodeJS.ProcessEnv): { code: number; out: string; err: string };
  ticket(id: string, extra?: { labels?: string[]; priority?: number }): string;
}

export function sandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), "foundry-test-"));
  // Not a test hook: one registered inside a `before` hook runs as soon as that hook ends.
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const repo = (name: string, files: { [path: string]: string }) => {
    const dir = join(base, name);
    mkdirSync(dir);
    git(dir, "init", "--quiet", "--initial-branch=main");
    write(dir, files);
    commitAll(dir, "chore: start");
    return dir;
  };
  repo("greeter", { "package.json": '{"type":"module"}\n', "slug.js": SLUG, "slug.test.js": SLUG_TEST });
  repo("handbook", { "index.md": "# Handbook\n\n[Leave](leave.md)\n", "leave.md": "# Leave\n", "check-links.sh": "test -f leave.md\n" });
  const factory = join(base, "factory-repo");
  mkdirSync(factory);
  git(factory, "init", "--quiet", "--initial-branch=main");
  cpSync(fileURLToPath(new URL("fixtures/factory", import.meta.url)), join(factory, "factory"), { recursive: true });
  commitAll(factory, "chore: add the factory");

  // The workspace is <data>/runs/<id>/workspace, so the steps find these four folders up.
  const data = join(base, "data");
  mkdirSync(data);
  const scripts = (change: string, repair = "true") => write(data, { "change.sh": `${change}\n`, "repair.sh": `${repair}\n` });
  scripts("echo 'Titles are trimmed.' >> CHANGES.md");

  return {
    base, factory, data, scripts,
    cli(args, env = {}) {
      const result = spawnSync(process.execPath, [CLI, ...args, "--factory", factory, "--data", data], {
        encoding: "utf8", env: { ...clean(), ...env }, timeout: 60_000,
      });
      return { code: result.status ?? -1, out: result.stdout, err: result.stderr };
    },
    ticket(id, extra = {}) {
      const path = join(base, `${id}.json`);
      writeFileSync(path, JSON.stringify({ id, title: "Trim spaces from slugs", body: "A title with two spaces makes a double dash.", ...extra }));
      return path;
    },
  };
}

/** The run id and end state on each line `foundry run` prints. */
export function runsIn(out: string): { id: string; state: string }[] {
  return [...out.matchAll(/^(r-\S+)\s+\S+\s+\S+\s+(\S+)/gm)].map((m) => ({ id: m[1]!, state: m[2]! }));
}

/** A clock that moves one second per journal event, so that durations are exact. */
/** Resolves when a file appears; gives up with the test. */
export function appears(dir: string, name: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const watcher = watch(dir, { signal }, () => check());
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    const check = () => {
      if (!existsSync(join(dir, name))) return;
      watcher.close();
      resolve();
    };
    check();
  });
}

export function steppingClock(): () => number {
  let at = Date.parse("2026-12-01T09:00:00Z");
  return () => (at += 1000);
}
