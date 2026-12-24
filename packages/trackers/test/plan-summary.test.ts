// Intent: a bug seen on a real ticket. The comment that asks for a plan's approval cut the plan's summary at 300
// characters, so people read "JPEG and PNG behave as" and nothing after it. What people read above "For agents" ends at
// a sentence or an ellipsis. The question is the one Conveyor wrote for that ticket, without its steps and risks.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { GateRow, RunRow } from "@conveyor/kernel";
import { askText } from "@conveyor/trackers";

const TITLE = "Approve the plan for GH-46, WebP with EXIF orientation is measured turned but shown unturned?";
const SUMMARY =
  "From now on, a WebP's EXIF orientation is ignored everywhere, matching the ticket's statement that browsers show such files unturned. Uploads record the WebP's unturned width and height and store it without the orientation tag, and the variants job no longer turns WebP pixels. JPEG and PNG behave as before.";

const comment = (summary: string) => {
  const gate = { runId: "r-mxovahwf-290a63", step: "approve", visit: 1, question: `${TITLE}\n${summary}`, choices: ["approve", "reject"], expiresAt: Date.parse("2026-12-22T15:42:51.832Z") };
  const [people, agents] = askText({ runId: gate.runId } as RunRow, gate as GateRow, true).split("<details>");
  return { shown: people!.split("\n")[3], agents: agents! };
};

test("a plan summary too long for the approval comment ends at its last whole sentence, and agents get all of it", () => {
  const { shown, agents } = comment(SUMMARY);
  assert.equal(shown, "From now on, a WebP's EXIF orientation is ignored everywhere, matching the ticket's statement that browsers show such files unturned. Uploads record the WebP's unturned width and height and store it without the orientation tag, and the variants job no longer turns WebP pixels.");
  assert.ok(agents.includes(SUMMARY));
});

test("a plan summary that is one sentence too long for the approval comment ends at a whole word and an ellipsis", () => {
  const { shown } = comment(SUMMARY.replace("unturned. Uploads", "unturned; uploads").replace("pixels. JPEG", "pixels; JPEG"));
  assert.equal(shown, "From now on, a WebP's EXIF orientation is ignored everywhere, matching the ticket's statement that browsers show such files unturned; uploads record the WebP's unturned width and height and store it without the orientation tag, and the variants job no longer turns WebP pixels; JPEG and PNG behave…");
});
