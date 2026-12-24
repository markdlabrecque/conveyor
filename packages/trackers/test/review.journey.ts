// Intent: "Conveyor's reviewer sends every real fault it can name ... to the fix round", and harmless notes stay notes.
// The cases are recorded reviews: four that delivered a fault their notes had named, and two of changes that needed no
// later fix. The reviewer gets the recorded instructions, ticket and diff and no repository, with the real model through the
// `claude` command on its own sign-in or CLAUDE_CODE_OAUTH_TOKEN. It spends that subscription, so it runs only on request.
// `convey bench review` scores the labelled set in ./fixtures/reviews/labelled through the same prompt and call.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadDefinitions } from "@conveyor/kernel";
import { askReviewer, renderReview, reviewStep } from "../../bench/src/review/ask.ts";

const CASES = fileURLToPath(new URL("./fixtures/reviews/", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const asked = process.env.CONVEYOR_REVIEW_LIVE === "1";
// One case, or all of them: a run costs money.
const only = new RegExp(process.env.CONVEYOR_REVIEW_CASE ?? "");

// Files only: the labelled set sits in a folder beside them, in another shape.
const files = readdirSync(CASES, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".json") && only.test(f.name));
for (const { name: file } of files) {
  const { source, ticket, diff, system, fault } = JSON.parse(readFileSync(join(CASES, file), "utf8"));
  const name = fault ? `the reviewer blocks the fault of the ${source}` : `the reviewer lets the clean ${source} go on`;
  test(name, { skip: asked ? false : "CONVEYOR_REVIEW_LIVE is not 1", timeout: 600_000 }, async (t) => {
    const { definitions } = await loadDefinitions(ROOT, { dirty: true });
    const step = reviewStep(definitions);
    const { blocking, costUsd } = await askReviewer({ model: step.model, prompt: renderReview(step.prompt, { ticket, diff }), system, schema: step.out });
    t.diagnostic(`list price $${costUsd.toFixed(4)}; blocking: ${JSON.stringify(blocking)}`);
    if (!fault) return assert.deepEqual(blocking, []);
    const [where, what] = fault.map((f: string) => new RegExp(f, "i"));
    assert.ok(blocking.some((b) => where.test(b) && what.test(b)), `no blocking finding names ${fault.join(" and ")}`);
  });
}
