// What the joined journeys share: the real engine, real Docker and a played host, with the networks each container
// stood on watched while it ran, and what a run must leave behind.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DockerExecutor } from "@foundry/sandbox";
import { played } from "../../trackers/test/harness.ts";
import { commitAll } from "../../trackers/test/support.ts";
import { containers } from "./browse-support.ts";

export const run = promisify(execFile);
const EVIDENCE = process.env.JOURNEY_EVIDENCE;
export const keep = (name: string, data: string | Buffer) => {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, name), data);
};

/**
 * Each container of the runs with the networks it sat on and whether each was internal, seen while they run: a removed
 * one cannot be read afterwards. A browser container shares its app's network, so it shows none of its own.
 */
export function watchNetworks() {
  const seen = new Map<string, { run: string; networks: string[]; internal: boolean[] }>();
  const internal = new Map<string, boolean>();
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const names = (await run("docker", ["ps", "--all", "--filter", "label=foundry.run", "--format", '{{.Names}} {{.Label "foundry.run"}}'])).stdout.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]);
      for (const [name, label] of names) {
        if (seen.has(name)) continue;
        const networks = (await run("docker", ["inspect", name, "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}"]).catch(() => ({ stdout: "" }))).stdout.split(/\s+/).filter(Boolean);
        if (!networks.length) continue;
        for (const network of networks) {
          if (internal.has(network)) continue;
          const flag = (await run("docker", ["network", "inspect", network, "--format", "{{.Internal}}"]).catch(() => ({ stdout: "" }))).stdout.trim();
          // Docker's "none" network is not flagged internal but has no way out at all: the copy of a service's data runs on it.
          if (flag) internal.set(network, network === "none" || flag === "true");
        }
        seen.set(name, { run: label, networks, internal: networks.map((n) => internal.get(n) ?? false) });
      }
    } finally { busy = false; }
  }, 200);
  return { seen, stop: () => clearInterval(timer) };
}
export type Networks = ReturnType<typeof watchNetworks>["seen"];

/** What this run left in Docker, with when it was made and what owns it; the installed service may have runs of its own beside it. */
export const nothingLeft = async (runId: string) => {
  const left = containers(runId);
  if (!left.length) return;
  const detail = (await run("docker", ["ps", "--all", "--filter", "label=foundry.run", "--format", "{{.Names}} {{.Status}} created {{.CreatedAt}} {{.Labels}}"])).stdout;
  assert.fail(`left behind by ${runId}:\n${detail}`);
};

export const waitMs = 40 * 60_000;
export const timeout = 50 * 60_000;

/** The pilot project of the played tracker, pointed at a repository, an environment and the browser workflow, with a gate that cannot fail. */
export const adapt = (repository: () => string, environment: string) => (made: { factory: string; repo: string }) => {
  made.repo = repository();
  const file = join(made.factory, "factory/projects/pilot.ts");
  const text = readFileSync(file, "utf8")
    .replace('environment: "node-24",', `environment: ${JSON.stringify(environment)},`)
    .replace(/gates: \[[\s\S]*?\n {2}\],/, 'gates: [{ name: "check", run: "node -e 0" }],')
    .replace('workflow: "ticket-to-merge-request",', 'workflow: "ticket-to-merge-request-browser",');
  writeFileSync(file, text);
  commitAll(made.factory, "chore: browser workflow");
};

export async function through(options: { repository: () => string; environment: string; settings: string; play: Parameters<typeof played>[1]; host?: "github" | "gitlab"; cache?: string }) {
  const watcher = watchNetworks();
  try {
    return await drive(options, watcher.seen);
  } finally {
    watcher.stop();
  }
}

async function drive(options: Parameters<typeof through>[0], seen: Networks) {
  const executor = new DockerExecutor({ cacheDir: options.cache ?? mkdtempSync(join(tmpdir(), "foundry-joined-cache-")) });
  const t = await played(options.host ?? "gitlab", options.play, ["alice"], undefined, options.settings, undefined, { executor, repo: adapt(options.repository, options.environment), waitMs });
  const engineRun = t.start();
  await engineRun.tick();
  t.say("alice", `/foundry approve ${t.plan()}`);
  await engineRun.tick();
  const [row] = await engineRun.runs();
  return { t, engineRun, row: row!, networks: new Map([...seen].filter(([, c]) => c.run === row!.runId || c.run.startsWith(`${row!.runId}-`))) };
}

/** Only a run's egress proxy may stand on a network that is not internal; every other container is on internal ones alone. */
export const internetless = (seen: Networks) => {
  const others = [...seen].filter(([name]) => !name.endsWith("-proxy"));
  assert.ok(others.length > 0, "no container of the runs was seen");
  assert.deepEqual(others.filter(([, c]) => c.internal.includes(false)).map(([name]) => name), [], "a container is on a network that is not internal");
};

