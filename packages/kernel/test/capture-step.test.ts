// Intent: CNV-133 - a capture step photographs the site before and after a change and names the pages that differ:
// identical pairs, a changed pixel, a different height, a changed status or PHP error, a page that fails in the
// baseline (needs_person before any change) and one that fails afterwards (recorded, and the run goes on). The browser
// is played by a fake workspace, as in the browser-step tests.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import {
  Artifacts, capture, capturePictures, command, encode, route, runCapture, workflow, type Captured, type CapturedPage, type CaptureOutput, type StepRecord,
} from "../src/index.ts";
import { scratch } from "./scratch.ts";

const pages = [{ name: "00-home", path: "/" }, { name: "01-shop", path: "/shop/" }];

/** A white picture, with one pixel turned black when `dot` is set. */
function png(height = 300, dot?: number): Buffer {
  const data = Buffer.alloc(200 * height * 4, 255);
  if (dot !== undefined) data.set([0, 0, 0, 255], dot * 4);
  return encode({ width: 200, height, data });
}

function shot(name: string, extra: Partial<CapturedPage> = {}, picture = png()): CapturedPage {
  const path = pages.find((p) => p.name === name)!.path;
  return { name, path, status: 200, phpErrors: [], hosts: [], pictures: [{ png: picture, top: 0, width: 200, height: picture.readUInt32BE(20) }], ...extra };
}

const workspace = (captured: Captured) => ({ capture: async () => captured });

/** A baseline of both pages, then a second capture of what `after` gives, compared with it. */
async function pair(after: CapturedPage[]) {
  const artifacts = new Artifacts(scratch("capture-step"));
  const common = { pages, artifacts, runId: "r-1", signal: new AbortController().signal };
  const baseline = await runCapture({ ...common, workspace: workspace({ pages: [shot("00-home"), shot("01-shop")], notes: [] }) });
  assert.equal(baseline.status, "succeeded");
  const before = { step: "before", output: baseline.output as unknown as CaptureOutput };
  const result = await runCapture({ ...common, workspace: workspace({ pages: after, notes: [] }), before });
  return { artifacts, before: before.output, result, output: result.output as unknown as Required<CaptureOutput> };
}

test("identical pairs do not differ, and the pictures are kept as run artifacts", async () => {
  const { artifacts, before, result, output } = await pair([shot("00-home"), shot("01-shop")]);
  assert.equal(result.status, "succeeded");
  assert.equal(output.compared, "before");
  assert.deepEqual(output.changed, []);
  assert.deepEqual(output.pairs.map((p) => [p.name, p.differs, p.reasons]), [["00-home", false, []], ["01-shop", false, []]]);
  for (const picture of [...before.pages, ...output.pages].flatMap((p) => p.pictures)) {
    assert.ok(existsSync(artifacts.path("r-1", picture.artifact)));
    assert.deepEqual(await artifacts.readBytes("r-1", picture.artifact), png());
  }
});

test("one changed pixel, a different height, a new status or a new PHP error makes a pair differ", async () => {
  const { output } = await pair([shot("00-home", {}, png(300, 200 * 120 + 7)), shot("01-shop", {}, png(320))]);
  assert.deepEqual(output.changed, ["00-home", "01-shop"]);
  assert.deepEqual(output.pairs.map((p) => p.reasons), [["picture 1 differs in its pixels from 120 px down"], ["picture 1 was 200 by 300 and is 200 by 320"]]);

  const broken = await pair([shot("00-home", { status: 500 }), shot("01-shop", { phpErrors: ["Fatal error: oops in /var/www/a.php on line 3"] })]);
  assert.deepEqual(broken.output.changed, ["00-home", "01-shop"]);
  assert.deepEqual(broken.output.pairs.map((p) => p.reasons), [
    ["its status was 200 and is 500"], ["it shows PHP errors: Fatal error: oops in /var/www/a.php on line 3"],
  ]);
});

const flow = workflow("pictures", { title: "Pictures", steps: { before: capture(), implement: command("true"), after: capture({ compare: "before" }), next: capture() }, flow: ["before", "implement", "after", "next"] });

test("a page that does not load in the baseline fails the step, and the run needs a person before any change", async () => {
  const artifacts = new Artifacts(scratch("capture-step"));
  const result = await runCapture({
    workspace: workspace({ pages: [shot("00-home"), { ...shot("01-shop", { status: null, failed: "the page gave no response" }), pictures: [] }], notes: [] }),
    pages, artifacts, runId: "r-1", signal: new AbortController().signal,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.status === "failed" && result.error, "pages did not load in the baseline: 01-shop: the page gave no response");
  const history: StepRecord[] = [{ step: "before", ...result }];
  assert.deepEqual(route(flow, history), { type: "end", state: "needs_person", reason: 'step "before" failed' });
});

test("a page that does not load after the change is recorded as differing, and the run goes on", async () => {
  const { result, output } = await pair([shot("00-home"), { ...shot("01-shop", { status: null, failed: "the page timed out" }), pictures: [] }]);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(output.changed, ["01-shop"]);
  assert.deepEqual(output.pairs[1]!.reasons, ["did not load: the page timed out", "its status was 200 and is none", "it took 1 picture and takes 0"]);
  const history: StepRecord[] = [
    { step: "before", status: "succeeded", output: null }, { step: "implement", status: "succeeded", output: null }, { step: "after", ...result },
  ];
  assert.deepEqual(route(flow, history), { type: "run", step: "next" });
});

// Intent: CNV-137 - a compare capture says whether any pair differs, and the judge is shown both sides of every part of
// the differing pairs only; a part missing on one side is named and not attached.
test("a compare capture says whether any pair differs, and the judge sees both sides of each part of differing pairs only", async () => {
  const same = await pair([shot("00-home"), shot("01-shop")]);
  assert.equal(same.output.differs, false);
  assert.deepEqual(await capturePictures(same.artifacts, "r-1", same.output, same.before), []);

  const two = { ...shot("01-shop"), pictures: [shot("01-shop").pictures[0]!, { png: png(), top: 300, width: 200, height: 300 }] };
  const { artifacts, before, output } = await pair([shot("00-home"), two]);
  assert.equal(output.differs, true);
  const shown = await capturePictures(artifacts, "r-1", output, before);
  assert.deepEqual(shown.map((p) => p.label), [
    "Picture: 01-shop, part 1 of 2, before the update.", "Picture: 01-shop, part 1 of 2, after the update.",
    "Not attached: 01-shop, part 2 of 2, before the update, which is missing.", "Picture: 01-shop, part 2 of 2, after the update.",
  ]);
  assert.deepEqual(shown[0]!.png, png());
  assert.equal(shown[2]!.png, undefined);
});
