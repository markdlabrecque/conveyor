// Intent: "Foundry's reviewer sends every real fault it can name ... to the fix round", and harmless notes stay notes.
// The cases are recorded reviews: four that delivered a fault their notes had named, and two of changes that needed no
// later fix. The reviewer gets the recorded instructions, ticket and diff and no repository, with the real model through the
// `claude` command on its own sign-in or CLAUDE_CODE_OAUTH_TOKEN. It spends that subscription, so it runs only on request.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadDefinitions } from "@foundry/kernel";
import { FIXED_ENV } from "../../agent/src/claude.ts";
import { renderPrompt } from "../../agent/src/prompt.ts";
import { scratch } from "../../kernel/test/scratch.ts";

const CASES = fileURLToPath(new URL("./fixtures/reviews/", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const asked = process.env.FOUNDRY_REVIEW_LIVE === "1";
// One case, or all of them: a run costs money.
const only = new RegExp(process.env.FOUNDRY_REVIEW_CASE ?? "");
// As the agent step runs it: nothing of the caller's Claude Code settings, only where it signs in.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE") || k === "CLAUDE_CONFIG_DIR" || k === "CLAUDE_CODE_OAUTH_TOKEN")),
  ...FIXED_ENV,
};

for (const file of readdirSync(CASES).filter((f) => only.test(f))) {
  const { source, ticket, diff, system, fault } = JSON.parse(readFileSync(join(CASES, file), "utf8"));
  const name = fault ? `the reviewer blocks the fault of the ${source}` : `the reviewer lets the clean ${source} go on`;
  test(name, { skip: asked ? false : "FOUNDRY_REVIEW_LIVE is not 1", timeout: 600_000 }, async (t) => {
    const { definitions } = await loadDefinitions(ROOT, { dirty: true });
    const step = definitions.workflows["ticket-to-merge-request"]!.steps.review!;
    assert.ok(step.kind === "agent");
    const prompt = renderPrompt(step.agent!.prompt!.text!, { ticket, inputs: { diff, "rework.made_up": null } });
    const empty = scratch("review");
    t.after(() => rmSync(empty, { recursive: true, force: true }));
    const run = spawnSync("claude", ["--print", "--model", step.agent!.model, "--tools", "", "--output-format", "json",
      "--json-schema", JSON.stringify(step.out), "--append-system-prompt", system, "--setting-sources=", "--strict-mcp-config", "--no-session-persistence"],
    { cwd: empty, env, input: prompt, encoding: "utf8", maxBuffer: 1 << 26 });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const result = JSON.parse(run.stdout);
    const blocking: string[] = result.structured_output.blocking;
    t.diagnostic(`list price $${result.total_cost_usd.toFixed(4)}; blocking: ${JSON.stringify(blocking)}`);
    if (!fault) return assert.deepEqual(blocking, []);
    const [where, what] = fault.map((f: string) => new RegExp(f, "i"));
    assert.ok(blocking.some((b) => where.test(b) && what.test(b)), `no blocking finding names ${fault.join(" and ")}`);
  });
}
