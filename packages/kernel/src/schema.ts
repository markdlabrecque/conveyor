import { Ajv } from "ajv";
import type { Json, Schema, StepDef, McpLock } from "./types.ts";

/** The shape of what a step hands on. Branches and references are checked against it. */
export function outputSchema(step: StepDef, lock: McpLock | null): Schema | null {
  const object = (properties: Schema): Schema => ({ type: "object", properties });
  switch (step.kind) {
    case "command": return object({ exitCode: { type: "integer" }, output: { type: "string" } });
    case "gate": return object({ passed: { type: "boolean" }, results: { type: "array" }, failures: { type: "array" }, preexisting: { type: "array" } });
    case "human": return object({ choice: { type: "string", enum: step.choices }, comment: { type: "string" } });
    case "deliver": return object({ url: { type: "string" }, branch: { type: "string" } });
    case "agent": return step.out ?? null;
    case "mcp": return step.out ?? lock?.servers?.[step.server]?.tools?.[step.tool]?.outputSchema ?? null;
    default: return null;
  }
}

/** Returns the reason `value` does not match `schema`, or null. */
export function mismatch(schema: Schema, value: Json): string | null {
  const ajv = new Ajv({ allErrors: true, strict: false });
  const check = ajv.compile(schema);
  return check(value) ? null : ajv.errorsText(check.errors, { dataVar: "output" });
}

export function schemaError(schema: Schema): string | null {
  try {
    new Ajv({ strict: false }).compile(schema);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}
