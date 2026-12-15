import { createHash } from "node:crypto";
import type { Json } from "./types.ts";

/** JSON with sorted keys, so equal data hashes equally however it was written. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export const hashOf = (value: unknown): string => sha256(canonical(value));

/** Throws when a value is not plain JSON data: a function, a class instance, undefined or a non-finite number. */
export function assertPlain(value: unknown, path: string, seen = new Set<object>()): asserts value is Json {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (seen.has(value)) throw new Error(`${path} refers to itself`);
    if (Array.isArray(value) || proto === Object.prototype || proto === null) {
      seen.add(value);
      for (const [key, child] of Object.entries(value)) assertPlain(child, `${path}.${key}`, seen);
      seen.delete(value);
      return;
    }
  }
  throw new Error(`${path} is not plain data (${typeof value === "object" ? "class instance" : String(typeof value)})`);
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function durationMs(text: unknown): number | null {
  const match = typeof text === "string" ? /^(\d+)(ms|s|m|h|d)$/.exec(text) : null;
  return match && Number(match[1]) > 0 ? Number(match[1]) * UNITS[match[2]!]! : null;
}
