// Intent: FOUN-48's section of the plan - Conveyor checks each picture is a PNG, uploads it to the project, and writes
// a short "Before and after" section: the first page's desktop pair open, its phone pair folded, other pages for
// agents; a picture that cannot be posted is left out and never stops a delivery. The files are the Registry's
// support lookup pair from merge request 289.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { BrowserOutput, Picture } from "@conveyor/kernel";
import { postPictures } from "@conveyor/trackers";

const file = (name: string) => readFileSync(new URL(`../../kernel/test/fixtures/browser/${name}.png`, import.meta.url));
const bytes: Record<string, Buffer> = {
  "support-before": file("support-before"), "support-after": file("support-after"),
  "phone-before": file("phone-before"), "phone-after": file("phone-after"),
  junk: Buffer.from("this is not a picture"),
};
const ref = (artifact: string) => ({ artifact, width: 1, height: 1, bytes: bytes[artifact]!.length });
const picture = (page: string, view: "desktop" | "phone", before: string, after: string): Picture => ({
  page, view, state: "changed", before: ref(before), after: ref(after), caption: "",
});
const output = (pictures: Picture[]): BrowserOutput => ({
  outcome: "verified", line: "Looked at 2 pages.", broken: false, reason: "", notes: [], pictures,
  pages: [{ name: "support", address: "/support", signIn: true }, { name: "home", address: "/", signIn: false }] as any,
});
const read = async (artifact: string) => bytes[artifact]!;
const uploader = () => {
  const names: string[] = [];
  return { names, upload: async ({ name, bytes: body }: { name: string; bytes: Buffer }) => (names.push(name), { url: `/uploads/${"a".repeat(8)}/${name}`, size: body.length }) };
};

describe("the pictures a change request shows", () => {
  test("the first page's desktop pair is open, the phone pair folded, the other page for agents", async () => {
    const forge = uploader();
    const posted = await postPictures(output([
      picture("support", "desktop", "support-before", "support-after"),
      picture("support", "phone", "phone-before", "phone-after"),
      picture("home", "desktop", "support-before", "support-after"),
    ]), read, forge as any, "GL-7");
    const text = posted.section.join("\n");
    assert.match(text, /^\*\*Before and after\*\*/);
    assert.match(text, /<details open><summary>Desktop, 1280 px wide<\/summary>[\s\S]*GL-7-support-desktop-before\.png[\s\S]*GL-7-support-desktop-after\.png/);
    assert.match(text, /<details><summary>Phone, 390 px wide<\/summary>[\s\S]*GL-7-support-phone-after\.png/);
    assert.ok(!text.includes("-home-"), "the other page is not in the open part");
    assert.match(posted.agents.join("\n"), /\*\*\/\*\*/);
    assert.match(posted.agents.join("\n"), /GL-7-home-desktop-after\.png/);
    assert.equal(forge.names.length, 6);
  });

  test("a file that is not a PNG is not uploaded, and the delivery still gets its section", async () => {
    const forge = uploader();
    const posted = await postPictures(output([picture("support", "desktop", "junk", "support-after")]), read, forge as any, "GL-7");
    assert.deepEqual(forge.names, ["GL-7-support-desktop-after.png"]);
    assert.match(posted.section.join("\n"), /not shown/);
    assert.match(posted.agents.join("\n"), /The before picture of support \(desktop\) was not posted/);
  });

  test("an upload the forge refuses leaves the picture out and says why", async () => {
    const posted = await postPictures(output([picture("support", "desktop", "support-before", "support-after")]), read, {
      upload: async () => { throw new Error("413 too large"); },
    } as any, "GL-7");
    assert.match(posted.agents.join("\n"), /was not posted: 413 too large/);
    assert.ok(!posted.section.join("\n").includes("!["));
  });

  test("a forge that cannot hold pictures gets one line", async () => {
    const posted = await postPictures(output([picture("support", "desktop", "support-before", "support-after")]), read, {}, "GL-7");
    assert.deepEqual(posted.section, []);
    assert.match(posted.line, /no way to hold them/);
  });

  test("identical pairs say there is no visible difference, without a picture", async () => {
    const forge = uploader();
    const posted = await postPictures(output([{ page: "support", view: "desktop", state: "same", after: ref("support-after"), caption: "" }]), read, forge as any, "GL-7");
    assert.match(posted.section.join("\n"), /No visible difference\./);
    assert.ok(!posted.section.join("\n").includes("!["));
  });

  test("an old version that started but gave no picture of a page is not said to have failed to start", async () => {
    const only = { page: "support", view: "desktop" as const, state: "after-only" as const, after: ref("support-after"), caption: "" };
    const started = await postPictures(output([only]), read, uploader() as any, "GL-7");
    assert.match(started.section.join("\n"), /The old version gave no picture of this page\./);
    assert.ok(!started.section.join("\n").includes("did not start"));
    const failed = await postPictures({ ...output([only]), outcome: "base-failed" }, read, uploader() as any, "GL-7");
    assert.match(failed.section.join("\n"), /The old version did not start\./);
  });

  test("uploads that hang use one shared budget, and the pictures not posted by then are left out, not waited for", { timeout: 5_000 }, async (t) => {
    // FOUN-101: a timer can fire while the clock is still short of the budget's end, and one more upload started. The clock stands still here, so the timer is always the early one.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let calls = 0;
    const started = performance.now();
    const posted = await postPictures(output([
      picture("support", "desktop", "support-before", "support-after"), picture("support", "phone", "phone-before", "phone-after"),
    ]), read, { upload: () => (calls++, new Promise<never>(() => {})) } as any, "GL-7", { budgetMs: 150 });
    assert.ok(performance.now() - started < 2_000, "the delivery waited for hanging uploads");
    assert.equal(calls, 1, "the second upload was not started once the budget was spent");
    assert.match(posted.agents.join("\n"), /was not posted: the upload was too slow/);
    assert.match(posted.agents.join("\n"), /was not posted: the time for uploads was used up/);
  });
});
