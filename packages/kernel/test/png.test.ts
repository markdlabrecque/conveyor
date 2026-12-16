// Intent: FOUN-48 piece 1, points 5 and 6 - a picture pair is cropped to the first difference, identical pairs are told
// apart, and a file is posted only when it is a whole PNG within the size cap. The pictures are real readings: the
// support lookup page and the phone view of merge request 289, before and after, as the browser took them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkPng, crop, cropRows, decode, differ, encode, MAX_PICTURE_BYTES } from "../src/png.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/browser/${name}.png`, import.meta.url));

test("a real screenshot is read, and a copy of it written again is the same picture", () => {
  const file = fixture("support-before");
  const raster = decode(file)!;
  assert.deepEqual([raster.width, raster.height], [960, 175]);
  const again = decode(encode(raster))!;
  assert.equal(differ(raster, again), null);
});

test("the support pair differs in a band of rows, and the phone pair from row 123 to the bottom", () => {
  const support = differ(decode(fixture("support-before"))!, decode(fixture("support-after"))!);
  assert.deepEqual(support, { top: 56, bottom: 66, left: 245, right: 340 });
  const phone = differ(decode(fixture("phone-before"))!, decode(fixture("phone-after"))!);
  assert.deepEqual(phone, { top: 123, bottom: 329, left: 15, right: 374 });
});

test("two identical pictures do not differ", () => {
  assert.equal(differ(decode(fixture("phone-before"))!, decode(fixture("phone-before"))!), null);
});

test("a page that grew differs below the shorter picture, though every shared pixel is the same", () => {
  const short = decode(fixture("support-before"))!;
  const tall = crop(short, 0, 200);
  assert.deepEqual(differ(short, tall), { top: 175, bottom: 199, left: 0, right: 959 });
});

test("the crop starts 80 rows above the first difference, keeps the full width and is at most 900 rows", () => {
  assert.deepEqual(cropRows({ top: 56, bottom: 66, left: 0, right: 10 }, 175), { top: 0, height: 147 });
  assert.deepEqual(cropRows({ top: 1000, bottom: 1010, left: 0, right: 10 }, 3000), { top: 920, height: 171 });
  assert.deepEqual(cropRows({ top: 1000, bottom: 5000, left: 0, right: 10 }, 6000), { top: 920, height: 900 });
});

test("a cropped picture holds the rows asked for and is white where the page ended sooner", () => {
  const raster = decode(fixture("support-before"))!;
  const piece = crop(raster, 100, 100);
  assert.deepEqual([piece.width, piece.height], [960, 100]);
  assert.equal(piece.data.readUInt32BE((90 * 960) * 4), 0xffffffff, "row 90 of the piece is below the page's 175 rows");
  assert.equal(piece.data.readUInt32BE(0), raster.data.readUInt32BE(100 * 960 * 4));
});

test("only a whole PNG within the size cap passes", () => {
  const file = fixture("support-after");
  assert.deepEqual(checkPng(file), { ok: true, width: 960, height: 175 });
  assert.equal(checkPng(file.subarray(0, file.length - 20)).ok, false, "a file cut short");
  assert.equal(checkPng(Buffer.from("GIF89a not a picture, but long enough to be read as a file header......")).ok, false);
  const flipped = Buffer.from(file);
  flipped[40] ^= 0xff;
  assert.match(checkPng(flipped).reason!, /not a whole PNG/, "a changed byte breaks a checksum");
  assert.match(checkPng(file, 1000).reason!, /over the cap of 1000/);
  assert.equal(MAX_PICTURE_BYTES, 8 * 1024 * 1024);
});
