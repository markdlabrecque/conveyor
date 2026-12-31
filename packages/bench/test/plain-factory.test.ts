// Intent: "Someone keeping the factory in a plain folder can still measure a change." The bench loads its cases, the role
// suite and the review set from Conveyor's own checkout, runs a saved plain folder version named by `--definitions`, and
// keeps its results under that version's id. No model is called: the agent is played, and the CLI runs without --yes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadDefinitions, saveVersion, versionsFolder } from "@conveyor/kernel";
import { benchHome, CONVEYOR, loadCases, loadSuite, resultsDir, reviewSetDir, runBench } from "@conveyor/bench";
import { scratch } from "../../kernel/test/scratch.ts";
import { EDGES, playedBench } from "./support.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CLI = join(ROOT, "packages/cli/src/conveyor.ts");

test("the bench runs a saved version of a plain factory folder, reading its cases from Conveyor's own checkout", async () => {
  const base = scratch("bench-plain");
  const plain = join(base, "plain");
  cpSync(join(ROOT, "factory"), plain, { recursive: true, filter: (src) => src !== join(ROOT, "factory", "bench") });
  appendFileSync(join(plain, "agents/implementer.md"), `\n${EDGES}\n`);
  assert.equal(existsSync(join(plain, "bench")), false);

  // Cases, the role suite and the review set come from Conveyor's copy.
  assert.equal(benchHome(plain), CONVEYOR);
  assert.deepEqual((await loadCases(plain)).map((c) => c.id), (await loadCases(ROOT)).map((c) => c.id));
  assert.ok((await loadSuite(plain)).trials >= 1);
  assert.equal(reviewSetDir(plain), reviewSetDir(ROOT));

  // The version with the line is saved, then the folder changes: the bench must run the saved one.
  const data = join(base, "d");
  mkdirSync(data);
  const saved = await loadDefinitions(plain);
  await saveVersion(data, saved);
  const id = saved.commit!;
  assert.match(id, /^folder-[0-9a-f]{64}$/);
  appendFileSync(join(plain, "agents/implementer.md"), "\nOne more line, after the version was saved.\n");
  assert.notEqual((await loadDefinitions(plain)).commit, id);

  const bench = join(data, "bench");
  const [result, ...rest] = await runBench({
    factory: plain, data: bench, versions: data, definitions: id.slice(0, 20), cases: ["small-fix"], trials: 1, agent: playedBench(),
  });
  assert.equal(rest.length, 0);
  assert.equal(result!.passed, true, result!.why);
  assert.equal(result!.definitions, id);
  assert.equal(readdirSync(resultsDir(bench, id)).length, 1);

  // The CLI without --yes starts nothing and names the saved version, kept in <data>/factories.
  const cli = spawnSync(process.execPath, [CLI, "bench", "run", "--factory", plain, "--data", data, "--definitions", id.slice(0, 20), "--case", "small-fix"], {
    encoding: "utf8", env: { ...process.env, CONVEYOR_HOME: "", NODE_TEST_CONTEXT: "", OTEL_EXPORTER_OTLP_ENDPOINT: "" }, timeout: 60_000,
  });
  assert.equal(cli.status, 2, cli.stderr);
  assert.match(cli.stdout, new RegExp(`^definitions ${id.slice(0, 19)}$`, "m"));
  assert.match(id.slice(0, 19), /^folder-[0-9a-f]{12}$/);
  assert.deepEqual(readdirSync(versionsFolder(data)), [id]);
});
