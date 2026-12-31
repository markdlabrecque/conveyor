import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { Json, Schema, StepDef, McpLock } from "./types.ts";

/** The shape of what a step hands on. Branches and references are checked against it. */
export function outputSchema(step: StepDef, lock: McpLock | null): Schema | null {
  const object = (properties: Schema): Schema => ({ type: "object", properties });
  switch (step.kind) {
    case "command": return object({ exitCode: { type: "integer" }, output: { type: "string" }, hosts: { type: "array", items: { type: "string" } } });
    case "gate": return object({ passed: { type: "boolean" }, results: { type: "array" }, failures: { type: "array" }, failingTests: { type: "array" }, preexisting: { type: "array" }, unchecked: { type: "array" }, unstable: { type: "array" }, askProtected: { type: "array" }, rules: { type: "object" } });
    case "human": return object({ choice: { type: "string", enum: step.choices }, comment: { type: "string" } });
    case "update": return object({ moved: { type: "boolean" }, target: { type: "string" }, conflicts: { type: "array", items: { type: "string" } }, from: { type: "string" } });
    case "deliver": return object({ url: { type: "string" }, branch: { type: "string" } });
    case "browser": return object({ outcome: { type: "string" }, head: { type: "string" }, line: { type: "string" }, broken: { type: "boolean" }, pages: { type: "array" }, pictures: { type: "array" }, reason: { type: "string" }, notes: { type: "array" }, measured: { type: "array" }, tests: { type: "object" }, results: { type: "array" }, faults: { type: "array" }, of: { type: "string" }, points: { type: "array" }, corrections: { type: "array" }, stuck: { type: "boolean" }, text: { type: "array" }, artifact: { type: "string" } });
    case "preflight": return object({ passed: { type: "boolean" }, problems: { type: "array", items: { type: "string" } }, snapshot: { type: "string" }, pages: { type: "array" } });
    case "site": return object({ url: { type: "string" } });
    case "site-update": return object({
      ...Object.fromEntries(["updated", "raised", "databaseUpgrades", "failed", "pending", "availableNotApplied", "unchecked", "skippedThemes", "hosts", "repairs", "repairFiles", "configChanges"].map((k) => [k, { type: "array" }])),
      repairable: { type: "boolean" },
    });
    case "site-check": return object({ installed: { type: "boolean" }, offered: { type: "array" }, unchecked: { type: "array" }, skippedThemes: { type: "array" }, nothing: { type: "boolean" }, hosts: { type: "array" }, cms: { type: "string" } });
    case "site-verdict": return object({ passed: { type: "boolean" }, pages: { type: "array" }, pending: { type: "array" } });
    case "capture": return object({ differs: { type: "boolean" }, pages: { type: "array" }, notes: { type: "array", items: { type: "string" } }, compared: { type: "string" }, pairs: { type: "array" }, changed: { type: "array", items: { type: "string" } } });
    case "agent": return step.out ?? null;
    // A tool with no output schema hands on its text.
    case "mcp": return step.out ?? lock?.servers?.[step.server]?.tools?.[step.tool]?.outputSchema ?? object({ text: { type: "string" } });
    default: return null;
  }
}

/** MCP tool schemas are JSON Schema 2020-12 unless they say otherwise. */
function compiler(schema: Schema) {
  const options = { allErrors: true, strict: false };
  return String(schema.$schema ?? "").includes("draft-07") ? new Ajv(options) : new Ajv2020(options);
}

/** Returns the reason `value` does not match `schema`, or null. */
export function mismatch(schema: Schema, value: Json): string | null {
  const ajv = compiler(schema);
  const check = ajv.compile(schema);
  return check(value) ? null : ajv.errorsText(check.errors, { dataVar: "output" });
}

export function schemaError(schema: Schema): string | null {
  try {
    compiler(schema).compile(schema);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}
