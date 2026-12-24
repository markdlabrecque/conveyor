// One trace per run and one span per step, built from the journal and sent as
// OTLP over HTTP. The ids come from the run id, so a later piece can hand the
// same trace context to the agent's own telemetry.
import { sha256 } from "./canonical.ts";
import type { Event } from "./journal.ts";

export const traceId = (runId: string) => sha256(runId).slice(0, 32);
export const spanId = (runId: string, step: string, visit: number) => sha256(`${runId}:${step}:${visit}`).slice(0, 16);
const rootId = (runId: string) => sha256(`${runId}:run`).slice(0, 16);
export const traceparent = (runId: string, step: string, visit: number) => `00-${traceId(runId)}-${spanId(runId, step, visit)}-01`;

/** The ids in a W3C traceparent, or null when it is not one. */
export function parseTraceparent(value: unknown): { traceId: string; spanId: string } | null {
  const match = typeof value === "string" ? /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(value) : null;
  return match && !/^0+$/.test(match[1]!) && !/^0+$/.test(match[2]!) ? { traceId: match[1]!, spanId: match[2]! } : null;
}

type Value = string | number | boolean | null | undefined;

function attributes(values: { [key: string]: Value }) {
  return Object.entries(values).filter(([, v]) => v !== null && v !== undefined).map(([key, v]) => ({
    key,
    value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v }
      : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v },
  }));
}

const nanos = (ms: number) => `${BigInt(ms) * 1_000_000n}`;

export function tracePayload(events: Event[]) {
  const first = events[0]!;
  const based = events.findLast((e) => e.type === "run.based")?.payload.baseCommit;
  const manifest = { ...first.payload.manifest, ...(based && { baseCommit: based }) };
  const runId = first.runId;
  // A rename by `convey tickets migrate` comes long after the run, so it does not end it.
  const end = events.findLast((e) => e.type !== "run.renamed") ?? first;
  const finished = events.findLast((e) => e.type === "run.finished");
  const spans = new Map<string, { started: Event; last: Event; attempts: number; usage: { [k: string]: number }; events: object[] }>();

  for (const event of events) {
    if (!event.step) continue;
    const key = spanId(runId, event.step, event.payload.visit);
    let span = spans.get(key);
    if (!span) {
      if (event.type !== "step.started") continue;
      spans.set(key, (span = { started: event, last: event, attempts: 0, usage: {}, events: [] }));
    }
    span.last = event;
    if (event.type === "step.started") span.attempts = event.attempt!;
    else span.events.push({ name: event.type, timeUnixNano: nanos(event.at), attributes: attributes({ "conveyor.attempt": event.attempt, "conveyor.status": event.payload.status }) });
    for (const [name, value] of Object.entries((event.payload.usage ?? {}) as { [k: string]: number })) {
      span.usage[name] = (span.usage[name] ?? 0) + value;
    }
  }

  // The traces of the callers who started or steered the run, joined as links.
  const callers = [...new Set(events.map((e) => e.payload.manifest?.traceparent ?? e.payload.traceparent).filter(Boolean) as string[])];
  const links = callers.flatMap((value) => {
    const parsed = parseTraceparent(value);
    return parsed ? [parsed] : [];
  });

  const base = { traceId: traceId(runId), kind: 1 };
  const root = {
    ...base,
    spanId: rootId(runId),
    name: `run ${manifest.workflow}`,
    ...(links.length && { links }),
    startTimeUnixNano: nanos(first.at),
    endTimeUnixNano: nanos(end.at),
    attributes: attributes({
      "conveyor.run.id": runId,
      "conveyor.project": manifest.project,
      "conveyor.workflow": manifest.workflow,
      "conveyor.definitions.commit": manifest.definitions.commit,
      "conveyor.definitions.hash": manifest.definitions.hash,
      "conveyor.definitions.pinned": manifest.definitions.pinned,
      "conveyor.base.commit": manifest.baseCommit,
      "conveyor.image.digest": manifest.image,
      "conveyor.mcp.lock.hash": manifest.mcpLockHash,
      "conveyor.ticket.id": manifest.ticket.id,
      "conveyor.ticket.hash": manifest.ticketHash,
      "conveyor.engine.version": manifest.engine,
      "conveyor.run.state": finished?.payload.state,
    }),
    status: { code: finished?.payload.state === "delivered" ? 1 : finished?.payload.state === "failed" ? 2 : 0 },
  };
  const steps = [...spans].map(([id, span]) => {
    const { started, last } = span;
    const done = last.type === "step.finished" ? last.payload : undefined;
    const exitCode = done?.output?.exitCode;
    const results = done?.output?.results as { name: string; exitCode: number }[] | undefined;
    return {
      ...base,
      spanId: id,
      parentSpanId: root.spanId,
      name: started.step!,
      startTimeUnixNano: nanos(started.at),
      endTimeUnixNano: nanos(last.at),
      attributes: attributes({
        "conveyor.step.id": started.step,
        "conveyor.step.kind": started.payload.kind,
        "conveyor.step.visit": started.payload.visit,
        "conveyor.step.attempts": span.attempts,
        "conveyor.step.status": done?.status,
        "conveyor.step.exit_code": exitCode,
        "conveyor.gate.exit_codes": results?.map((r) => `${r.name}=${r.exitCode}`).join(","),
        "gen_ai.request.model": started.payload.model,
        "gen_ai.usage.input_tokens": span.usage.inputTokens,
        "gen_ai.usage.output_tokens": span.usage.outputTokens,
        "conveyor.cost.usd": span.usage.costUsd,
        "conveyor.turns": span.usage.turns,
      }),
      events: span.events,
      status: { code: done?.status === "succeeded" ? 1 : done?.status === "error" ? 2 : 0 },
    };
  });

  return {
    resourceSpans: [{
      resource: { attributes: attributes({ "service.name": "conveyor", "service.version": manifest.engine }) },
      scopeSpans: [{ scope: { name: "@conveyor/kernel" }, spans: [root, ...steps] }],
    }],
  };
}

export async function exportTrace(endpoint: string, events: Event[]): Promise<void> {
  const response = await fetch(`${endpoint.replace(/\/+$/, "")}/v1/traces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(tracePayload(events)),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`the collector answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
}
