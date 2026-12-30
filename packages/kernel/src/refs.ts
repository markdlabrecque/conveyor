import type { Json, StepDef } from "./types.ts";

const TEMPLATE = /\{\{\s*([^{}]*?)\s*\}\}/g;

export function templatePaths(value: Json): string[] {
  if (typeof value === "string") return [...value.matchAll(TEMPLATE)].map((m) => m[1]!);
  if (Array.isArray(value)) return value.flatMap(templatePaths);
  if (value && typeof value === "object") return Object.values(value).flatMap(templatePaths);
  return [];
}

export function lookup(source: { [k: string]: Json }, path: string): Json | undefined {
  let value: Json | undefined = source;
  for (const part of path.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = (value as { [k: string]: Json })[part];
  }
  return value;
}

/** Fills `{{step.field}}` and `{{ticket.field}}`. An unknown name is an error. */
export function render(value: Json, source: { [k: string]: Json }): Json {
  if (typeof value === "string") {
    const whole = /^\{\{\s*([^{}]*?)\s*\}\}$/.exec(value);
    const get = (path: string) => {
      const found = lookup(source, path);
      if (found === undefined) throw new Error(`template: "${path}" has no value`);
      return found;
    };
    if (whole) return get(whole[1]!);
    return value.replace(TEMPLATE, (_, path: string) => {
      const found = get(path);
      return typeof found === "string" ? found : JSON.stringify(found);
    });
  }
  if (Array.isArray(value)) return value.map((v) => render(v, source));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, source)]));
  return value;
}

/**
 * Every `step.field` or `ticket.field` a step reads. A name in `in` ending in `?` is read when its step has run and is
 * null when it has not, such as a step in one arm of a branch.
 */
export function stepReferences(step: StepDef): string[] {
  switch (step.kind) {
    case "agent":
    case "browser":
    case "deliver": return (step.in ?? []).map((path) => path.replace(/\?$/, ""));
    case "mcp": return templatePaths(step.args ?? {});
    case "human": return templatePaths(step.question ?? "");
    case "capture": return step.compare ? [step.compare] : [];
    default: return [];
  }
}

/** Whether a step reads this path only if its step has run. */
export const isOptional = (step: StepDef, path: string): boolean => "in" in step && (step.in ?? []).includes(`${path}?`);
