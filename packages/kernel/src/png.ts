// PNG files as the browser step handles them: checked before they are posted, compared, and cropped to the first
// difference. Only what Playwright's screenshots use is decoded (8-bit grey, RGB or RGBA, no interlacing); a file
// that is a PNG but of another kind is posted as it is and never cropped.
import { deflateSync, inflateSync, crc32 } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The most a picture may weigh when Conveyor posts it. */
export const MAX_PICTURE_BYTES = 8 * 1024 * 1024;

export interface Raster { width: number; height: number; /** RGBA, row by row. */ data: Buffer }

function chunks(file: Buffer): { type: string; data: Buffer }[] | null {
  if (file.length < 33 || !file.subarray(0, 8).equals(SIGNATURE)) return null;
  const out: { type: string; data: Buffer }[] = [];
  let at = 8;
  while (at + 12 <= file.length) {
    const length = file.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > file.length) return null;
    const type = file.toString("latin1", at + 4, at + 8);
    const data = file.subarray(at + 8, at + 8 + length);
    if (crc32(file.subarray(at + 4, at + 8 + length)) !== file.readUInt32BE(at + 8 + length)) return null;
    out.push({ type, data });
    at = end;
    if (type === "IEND") return at === file.length ? out : null;
  }
  return null;
}

export interface PngCheck { ok: boolean; reason?: string; width?: number; height?: number }

/** Whether the bytes are one whole PNG within the size cap: signature, every chunk's checksum, a header and an end. */
export function checkPng(file: Buffer, maxBytes = MAX_PICTURE_BYTES): PngCheck {
  if (file.length > maxBytes) return { ok: false, reason: `it weighs ${file.length} bytes, over the cap of ${maxBytes}` };
  const parts = chunks(file);
  if (!parts) return { ok: false, reason: "it is not a whole PNG file" };
  const header = parts[0];
  if (header?.type !== "IHDR" || header.data.length !== 13) return { ok: false, reason: "it has no PNG header" };
  const width = header.data.readUInt32BE(0);
  const height = header.data.readUInt32BE(4);
  if (!width || !height || width > 20_000 || height > 60_000) return { ok: false, reason: `its size, ${width} by ${height}, is not a page picture` };
  if (!parts.some((p) => p.type === "IDAT")) return { ok: false, reason: "it holds no image data" };
  return { ok: true, width, height };
}

const CHANNELS: { [colorType: number]: number } = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** Null when the file is not a PNG this module reads. */
export function decode(file: Buffer): Raster | null {
  if (file.length > MAX_PICTURE_BYTES) return null;
  const parts = chunks(file);
  const header = parts?.[0];
  if (!parts || header?.type !== "IHDR") return null;
  const width = header.data.readUInt32BE(0);
  const height = header.data.readUInt32BE(4);
  const [depth, colorType, , , interlace] = [header.data[8]!, header.data[9]!, header.data[10]!, header.data[11]!, header.data[12]!];
  const channels = CHANNELS[colorType];
  if (depth !== 8 || !channels || interlace !== 0 || width * height > 120_000_000) return null;
  const stride = width * channels;
  let raw: Buffer;
  try {
    // The header's own size is all the data may hold: a file that inflates to more is not read, not buffered.
    raw = inflateSync(Buffer.concat(parts.filter((p) => p.type === "IDAT").map((p) => p.data)), { maxOutputLength: (stride + 1) * height });
  } catch {
    return null;
  }
  if (raw.length !== (stride + 1) * height) return null;
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? rows[y * stride + x - channels]! : 0;
      const up = y ? rows[(y - 1) * stride + x]! : 0;
      const upLeft = y && x >= channels ? rows[(y - 1) * stride + x - channels]! : 0;
      let add: number;
      switch (filter) {
        case 0: add = 0; break;
        case 1: add = left; break;
        case 2: add = up; break;
        case 3: add = (left + up) >> 1; break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
          add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          break;
        }
        default: return null;
      }
      rows[y * stride + x] = (line[x]! + add) & 0xff;
    }
  }
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const at = i * channels;
    const [r, g, b, a] = colorType === 0 ? [rows[at]!, rows[at]!, rows[at]!, 255]
      : colorType === 4 ? [rows[at]!, rows[at]!, rows[at]!, rows[at + 1]!]
      : [rows[at]!, rows[at + 1]!, rows[at + 2]!, colorType === 6 ? rows[at + 3]! : 255];
    data.set([r, g, b, a], i * 4);
  }
  return { width, height, data };
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

export function encode(raster: Raster): Buffer {
  const { width, height, data } = raster;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

export interface Difference {
  /** The first and the last row, and the leftmost and rightmost column, that differ. A page that grew or shrank differs below the shorter one. */
  top: number; bottom: number; left: number; right: number;
}

const pixelAt = (r: Raster, x: number, y: number): number | null => {
  if (x >= r.width || y >= r.height) return null;
  return r.data.readUInt32BE((y * r.width + x) * 4);
};

/** Where two pictures differ, or null when they are the same size and the same in every pixel. */
export function differ(before: Raster, after: Raster): Difference | null {
  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  let found: Difference | null = null;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixelAt(before, x, y) === pixelAt(after, x, y)) continue;
      found = found
        ? { top: found.top, bottom: y, left: Math.min(found.left, x), right: Math.max(found.right, x) }
        : { top: y, bottom: y, left: x, right: x };
    }
  }
  return found;
}

/** How much of the page above and below the difference stays in the picture, and the tallest a cropped picture is. */
export const CROP = { margin: 80, maxHeight: 900 };

/** The rows of a picture cropped to the first difference: from a margin above it, for at most `maxHeight`, in the full width. */
export function cropRows(difference: Difference, height: number, crop = CROP): { top: number; height: number } {
  const top = Math.max(0, difference.top - crop.margin);
  const wanted = Math.min(difference.bottom + crop.margin + 1, difference.top + crop.maxHeight - crop.margin) - top;
  return { top, height: Math.max(1, Math.min(wanted, height - top)) };
}

/** `height` rows from `top`, padded with white below when the picture ends sooner, so that a pair keeps one height. */
export function crop(raster: Raster, top: number, height: number): Raster {
  const stride = raster.width * 4;
  const have = Math.max(0, Math.min(height, raster.height - top));
  const data = Buffer.alloc(stride * height, 0xff);
  raster.data.copy(data, 0, top * stride, (top + have) * stride);
  return { width: raster.width, height, data };
}
