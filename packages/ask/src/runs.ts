// The tools about runs: what is going on now, which runs there were, what one
// run did, one step of it, and the text it left behind. Everything is read from
// the journal, the run's artifacts and health.json.
import {
  bothNames, diagnose, diagnosisLines,
  healthLine, outcomeOf, parseSince, PLAN_STEPS, queue, readHealth, redact, runTotal, shortVersion, standing, ticketMatches,
  type Event, type OpenGate, type RunRow, type StepRow,
} from "@conveyor/kernel";
import { brief } from "./page.ts";
import type { Chat, Source } from "./source.ts";

const RUN_ID = /^r-[a-z0-9]+-[0-9a-f]+$/;
const ARTIFACT = /^[0-9a-f]{64}$/;
type Payload = Event["payload"];

export const time = (at: number) => `${new Date(at).toISOString().slice(0, 19).replace("T", " ")}Z`;
export const span = (ms: number) => {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const money = (usd: number) => `$${usd.toFixed(4)}`;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
/** A run's cost: its steps' and its calls that are no step, such as its diagnosis. */
const costOf = (run: RunRow, steps: StepRow[]) => runTotal(run, steps.filter((s) => s.runId === run.runId), "costUsd");
const titleOf = (events: Event[]): string => events.find((e) => e.type === "run.manifest")?.payload.manifest.ticket.title ?? "";

export interface RunKey { run: string; project?: string }

/** A run by its id, or a ticket's newest run, with the ticket's other runs. */
export async function findRun(source: Source, { run: key, project }: RunKey): Promise<{ run: RunRow; others: RunRow[] }> {
  const all = await source.store.runs();
  const byId = RUN_ID.test(key) ? all.find((r) => r.runId === key) : undefined;
  // A ticket's runs by its id now or the one it had before `convey tickets migrate`, with the runs of the other.
  const found = byId ? [byId] : all.filter((r) => ticketMatches(r, key) && (!project || bothNames(project).includes(r.project)));
  const same = all
    .filter((r) => found.some((f) => bothNames(f.project).includes(r.project) && (ticketMatches(r, f.ticket) || (!!f.legacyTicket && ticketMatches(r, f.legacyTicket)))))
    .sort((a, b) => b.createdAt - a.createdAt);
  const run = byId ?? same[0];
  if (!run) throw new Error(`no run or ticket "${brief(key, 100)}"${project ? ` in project "${brief(project, 50)}"` : ""}; find_runs lists them`);
  if (!byId && same.some((r) => !bothNames(run.project).includes(r.project))) {
    throw new Error(`ticket "${run.ticket}" is in ${[...new Set(same.map((r) => r.project))].join(" and ")}; say which with project`);
  }
  return { run, others: same.filter((r) => r.runId !== run.runId) };
}

/** The chat's spending and limit, as both `now` and `settings` say them. */
export const chatSpending = ({ spentUsd, limitUsd }: Chat) =>
  `chat (the Ask panel's questions, not counted in the runs), last 24 hours: ${money(spentUsd)} before this question, ${limitUsd === null ? "with no 24-hour limit (dailyUsd is null)" : `of a 24-hour limit of $${limitUsd} (dailyUsd)`}`;

export async function now(source: Source): Promise<string> {
  const { store } = source;
  const at = Date.now();
  const health = readHealth(source.dataDir);
  const runs = await store.runs();
  const steps = await store.steps();
  const open = runs.filter((r) => r.finishedAt === null);
  const lines = [
    `As of ${time(at)} (times are UTC).`,
    "",
    "Health",
    health
      ? `health.json written ${span(at - health.writtenAt)} ago by process ${health.pid}${at - health.writtenAt > 15 * 60_000 ? "; that is old, so the service may not be running" : ""}`
      : "no health.json: convey serve has not written one in this data folder",
    healthLine(await queue(store), health, at),
    "",
    `Runs not finished: ${open.length}`,
  ];
  const gates: OpenGate[] = [];
  for (const run of open) {
    const { current: step, gate } = standing(await store.events(run.runId), at);
    if (gate) gates.push(gate);
    lines.push(`${run.runId} ${run.project} ${run.ticket} ${run.state}${step ? ` at ${step.step} (${step.status}, started ${time(step.startedAt)})` : ""}, cost so far ${money(costOf(run, steps))}`
      + `${run.resumeAt ? `, goes on at ${time(run.resumeAt)}` : ""}${run.reason ? `: ${brief(run.reason, 200)}` : ""}`);
  }
  lines.push("", `Open gates, waiting for a person: ${gates.length}`);
  for (const gate of gates) {
    const run = open.find((r) => r.runId === gate.runId)!;
    lines.push(`${run.runId} ${run.project} ${run.ticket} step ${gate.step} [${gate.choices.join("|")}], open since ${time(gate.openedAt)}, expires ${time(gate.expiresAt)}: ${brief(gate.question, 300)}`);
  }
  const cap = source.dailyCapUsd;
  lines.push("", "Spending (list price)", `runs, last 24 hours: ${money(await store.spent(at - 86_400_000))}${cap === undefined ? "" : ` of a daily cap of $${cap}`}`);
  if (source.chat) lines.push(chatSpending(await source.chat()));
  return lines.join("\n");
}

export async function findRuns(source: Source, args: { project?: string; state?: string; ticket?: string; since?: string }): Promise<string> {
  const since = args.since === undefined ? undefined : parseSince(args.since);
  const runs = (await source.store.runs())
    .filter((r) =>
      (!args.project || bothNames(args.project).includes(r.project)) && (!args.state || r.state === args.state) &&
      (!args.ticket || ticketMatches(r, args.ticket)) && (since === undefined || r.createdAt >= since))
    .sort((a, b) => b.createdAt - a.createdAt);
  const steps = await source.store.steps();
  const lines = [`${runs.length} runs match, newest first (times are UTC, costs list price).`];
  for (const run of runs) {
    const events = await source.store.events(run.runId);
    const outcome = outcomeOf(events);
    lines.push(`${run.runId} ${run.project} ${run.ticket} ${run.state}${outcome ? ` (change ${outcome.state})` : ""}, ${time(run.createdAt)}, `
      + `${run.finishedAt === null ? "not finished" : span(run.finishedAt - run.createdAt)}, ${money(costOf(run, steps))}: ${brief(titleOf(events), 80)}`
      + `${run.state === "delivered" || !run.reason ? "" : ` [${brief(run.reason, 120)}]`}`);
    lines.push(...diagnosed(events));
  }
  return lines.join("\n");
}

/** Why a failed or needs_person run stopped and what to do, as plain lines; none for any other run. */
const diagnosed = (events: Event[]): string[] => {
  const found = diagnose(events);
  return found ? diagnosisLines(found, "plain") : [];
};

/** A step's result in a few words. */
function gist(payload: Payload): string {
  if (payload.error) return `${payload.errorClass ? `${payload.errorClass}: ` : ""}${brief(payload.error, 200)}`;
  const out = payload.output;
  if (!out || typeof out !== "object") return "";
  const parts: string[] = [];
  if (typeof out.passed === "boolean") parts.push(out.passed ? "gates passed" : `failed: ${[...(out.failures ?? []), ...(out.rules?.blocked ?? []).map((r: string) => `rule:${r}`)].join(", ")}`);
  if (out.failingTestsCount) parts.push(`${out.failingTestsCount} failing tests, first ${brief(`${out.failingTests?.[0]?.gate}: ${out.failingTests?.[0]?.test}`, 120)}`);
  if (Array.isArray(out.blocking)) parts.push(out.blocking.length ? `${out.blocking.length} blocking: ${brief(String(out.blocking[0]), 160)}` : "nothing blocking");
  if (out.choice !== undefined) parts.push(`answered ${out.choice}${out.comment ? `: ${brief(out.comment, 120)}` : ""}`);
  if (out.url) parts.push(out.url);
  if (Array.isArray(out.points) && out.points.some((p: Payload) => p?.verdict)) parts.push(`ticket points: ${out.points.map((p: Payload) => p.verdict).join(", ")}`);
  if (Array.isArray(out.pictures)) parts.push(plural(out.pictures.length, "picture"));
  if (out.broken) parts.push("broken");
  if (typeof out.exitCode === "number") parts.push(`exit ${out.exitCode}`);
  if (typeof out.summary === "string") parts.push(brief(out.summary, 160));
  return parts.join("; ");
}

function happened(event: Event, started: Map<string, number>): string | null {
  const p = event.payload;
  const attempt = event.attempt && event.attempt > 1 ? `, attempt ${event.attempt}` : "";
  const key = `${event.step} ${p.visit}`;
  switch (event.type) {
    case "step.started": started.set(key, event.at); return null;
    case "step.finished": {
      const usage = p.usage;
      const took = started.has(key) ? ` ${span(event.at - started.get(key)!)}` : "";
      const after = p.retrying || (!p.final && !p.continues && !p.parked && p.status === "error") ? " (tried again)"
        : p.continues ? " (goes on from its files)" : p.parked ? " (parked)" : "";
      return `${event.step}${p.visit > 1 ? ` (visit ${p.visit})` : ""}${attempt}: ${p.status}${after}${took}${usage ? `, ${money(usage.costUsd ?? 0)}, ${plural(usage.turns ?? 0, "turn")}` : ""}. ${gist(p)}`;
    }
    case "step.interrupted": return `${event.step}: interrupted${attempt}`;
    case "stage.finished": return p.status === "succeeded" ? null : `stage ${p.stage}: ${p.status}${p.retrying ? " (tried again)" : ""}. ${brief(p.error ?? "", 200)}`;
    case "gate.opened": return `gate ${event.step} opened [${p.choices.join("|")}]`;
    case "gate.answered": return `gate ${event.step} answered ${p.choice}${p.comment ? `: ${brief(p.comment, 160)}` : ""}${started.has(key) ? ` after ${span(event.at - started.get(key)!)}` : ""}`;
    case "gate.expired": return `gate ${event.step} expired unanswered`;
    case "run.retried": return `RUN RETRIED from ${p.from ?? "the end"}, ${p.keep} finished steps kept; it had ended ${p.was?.state}: ${brief(p.was?.reason ?? p.reason ?? "", 160)}`;
    case "run.parked": return `run parked until ${time(p.resumeAt)}: ${brief(p.reason ?? "", 160)}`;
    case "run.held": return `run held: ${brief(p.reason ?? "", 160)}`;
    case "run.cancel_requested": return "cancel requested";
    case "run.finished": return `run finished ${p.state}: ${brief(p.reason ?? "", 300)}`;
    case "ticket.fast": return `no-plan-review label: ${brief(JSON.stringify(p), 160)}`;
    case "ticket.command": return `ticket command ${p.command}: ${p.outcome}${p.via ? ` by ${p.via}` : ""}${p.by ? ` (${p.by})` : ""}`;
    case "ticket.refused": return `ticket refused: ${brief(p.reason ?? JSON.stringify(p), 200)}`;
    case "change.reported": return `change request problem told on the ticket: ${brief(JSON.stringify(p), 200)}`;
    case "change.outcome": return `change request ${p.state}; ${p.peopleCommits} commits by people, ${p.revisions} revisions${p.url ? `, ${p.url}` : ""}`;
    default: return null;
  }
}

export async function runStory(source: Source, args: RunKey): Promise<string> {
  const { run, others } = await findRun(source, args);
  const events = await source.store.events(run.runId);
  const steps = await source.store.steps(run.runId);
  const outcome = outcomeOf(events);
  const retries = events.filter((e) => e.type === "run.retried").length;
  const lines = [
    `${run.runId}: ${run.project} ${run.ticket}, ${brief(titleOf(events), 150)}`,
    `workflow ${run.workflow}, definitions ${(run.definitions ? shortVersion(run.definitions) : "unpinned")}`,
    `state ${run.state}${run.reason ? `: ${brief(run.reason, 300)}` : ""}`,
    ...diagnosed(events),
    `started ${time(run.createdAt)}, ${run.finishedAt === null ? "not finished" : `finished ${time(run.finishedAt)} after ${span(run.finishedAt - run.createdAt)}`}`,
    `cost ${money(costOf(run, steps))} list price, ${runTotal(run, steps, "inputTokens")} input and ${runTotal(run, steps, "outputTokens")} output tokens, ${plural(retries, "retry", "retries")} of the run`,
    `change request: ${outcome ? `${outcome.state}, ${outcome.peopleCommits} commits by people, ${outcome.revisions} revisions` : run.state === "delivered" ? "no merge or close recorded" : "none delivered"}`,
    ...(others.length ? [`other runs of ${run.ticket}: ${others.map((r) => `${r.runId} (${r.state}, ${time(r.createdAt)})`).join(", ")}`] : []),
    "",
    "In order (times are UTC). step_detail gives one step's whole result; search_log its logs.",
  ];
  const started = new Map<string, number>();
  for (const event of events) {
    const line = happened(event, started);
    if (line) lines.push(`${time(event.at).slice(5)} ${line.trim()}`);
  }
  return lines.join("\n");
}

/** A recorded value as indented text, strings whole. */
function written(value: unknown, indent = ""): string[] {
  if (value === null || typeof value !== "object") return String(value).split("\n").map((line) => `${indent}${line}`);
  const entries = Array.isArray(value) ? value.map((v) => ["-", v] as const) : Object.entries(value).map(([k, v]) => [`${k}:`, v] as const);
  return entries.flatMap(([label, v]) => {
    const nested = v !== null && typeof v === "object";
    if (nested && !Object.keys(v).length) return [`${indent}${label} none`];
    const inner = written(v, `${indent}  `);
    return nested || inner.length > 1 ? [`${indent}${label}`, ...inner] : [`${indent}${label} ${inner[0]!.trim()}`];
  });
}

export async function stepDetail(source: Source, args: RunKey & { step: string; visit?: number }): Promise<string> {
  const { run } = await findRun(source, args);
  const events = await source.store.events(run.runId);
  // A re-plan's result replaces the plan's, so "plan" means the newest of them.
  const names = args.step === "plan" ? PLAN_STEPS : [args.step];
  const plan = args.step === "plan" && args.visit === undefined ? standing(events).plan : null;
  const ends = events.filter((e) => e.type === "step.finished" && names.includes(e.step!));
  const stages = events.filter((e) => e.type === "stage.finished" && e.payload.stage === args.step);
  // The plan that still counts; an ended run with none kept falls back to the newest finish.
  const last = (plan && ends.findLast((e) => e.step === plan.step && e.payload.visit === plan.visit))
    ?? (args.visit === undefined ? ends.at(-1) : ends.findLast((e) => e.payload.visit === args.visit));
  const name = last?.step ?? args.step;
  const visit = args.visit ?? last?.payload.visit;
  const begun = events.findLast((e) => e.type === "step.started" && e.step === name && (visit === undefined || e.payload.visit === visit));
  if (!last && !begun && !stages.length) {
    const known = [...new Set(events.flatMap((e) => e.type === "step.started" ? [e.step!] : e.type === "stage.finished" ? [e.payload.stage] : []))];
    throw new Error(`run ${run.runId} has no step "${brief(args.step, 100)}"${args.visit === undefined ? "" : ` visit ${args.visit}`}; it has ${known.join(", ")}`);
  }
  const lines = [`${run.runId} ${run.project} ${run.ticket}, step ${name}${visit === undefined ? "" : ` visit ${visit}`} (times are UTC)`];
  if (stages.length) {
    for (const { at, payload } of stages) lines.push(`${time(at)} ${payload.status}${payload.error ? `, ${payload.errorClass}: ${payload.error}` : ""}`);
    return lines.join("\n");
  }
  const visits = [...new Set(ends.map((e) => `${e.step} ${e.payload.visit}`))];
  if (visits.length > 1) lines.push(`visits recorded: ${visits.join(", ")}; visit chooses one`);
  const attempts = ends.filter((e) => e.step === name && e.payload.visit === visit);
  if (!attempts.length) {
    const gate = events.findLast((e) => e.type === "gate.opened" && e.step === name);
    lines.push(`not finished, started ${time(begun!.at)}`, ...(gate ? ["waiting at a gate:", gate.payload.question] : []));
    return lines.join("\n");
  }
  for (const [i, end] of attempts.entries()) {
    const p = end.payload;
    lines.push(`${time(end.at)} attempt ${end.attempt ?? i + 1}: ${p.status}${p.usage ? `, ${money(p.usage.costUsd ?? 0)}, ${plural(p.usage.turns ?? 0, "turn")}` : ""}`);
    if (p.error) lines.push(`error (${p.errorClass ?? "unclassed"}): ${p.error}`);
  }
  const { output } = attempts.at(-1)!.payload;
  if (output?.failingTests?.length) lines.push("", "failing tests:", ...written(output.failingTests, "  "));
  if (output !== null && output !== undefined) {
    const rest = typeof output === "object" && !Array.isArray(output) ? Object.fromEntries(Object.entries(output).filter(([k]) => k !== "failingTests")) : output;
    lines.push("", PLAN_STEPS.includes(name) ? "plan:" : "result:", ...written(rest, "  "));
  }
  return lines.join("\n");
}

/** Characters of a matching or neighbouring line an excerpt shows. */
const LINE = 300;

export async function searchLog(source: Source, args: RunKey & { text: string; step?: string; context?: number; matches?: number }): Promise<string> {
  const { run } = await findRun(source, args);
  const { context = 2, matches: limit = 20 } = args;
  const wanted = args.text.toLowerCase();
  const files = new Map<string, string>();
  for (const e of await source.store.events(run.runId)) {
    if (e.type !== "step.finished" || (args.step && e.step !== args.step)) continue;
    for (const [kind, name] of Object.entries((e.payload.artifacts ?? {}) as { [kind: string]: unknown })) {
      if (typeof name === "string" && ARTIFACT.test(name) && !files.has(name)) files.set(name, `${e.step} visit ${e.payload.visit} ${kind}`);
    }
  }
  const excerpts: string[] = [];
  let found = 0;
  let gone = 0;
  for (const [name, label] of files) {
    let text: string;
    try {
      text = await source.artifacts.read(run.runId, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      gone++;
      continue;
    }
    // Pictures are no text to search. The whole file is redacted before any line is cut out of it.
    if (text.includes("\0")) continue;
    const lines = redact(text).split("\n");
    let shown = -1;
    for (const [i, line] of lines.entries()) {
      if (!line.toLowerCase().includes(wanted)) continue;
      found++;
      if (found > limit) continue;
      const from = Math.max(i - context, shown + 1);
      const to = Math.min(i + context, lines.length - 1);
      if (from > to) continue;
      excerpts.push("", `-- ${label}, from line ${from + 1} of ${lines.length}`);
      for (let n = from; n <= to; n++) excerpts.push(`${n + 1}: ${excerpt(lines[n]!, wanted)}`);
      shown = to;
    }
  }
  return [
    `${found} lines of ${run.runId} ${run.ticket} contain "${brief(args.text, 100)}", in ${files.size} logs and transcripts${args.step ? ` of step ${brief(args.step, 50)}` : ""}.`,
    ...(gone ? [`${gone} of those files are no longer kept, so they were not searched.`] : []),
    ...(found > limit ? [`Only the first ${limit} are shown, ${found - limit} left out: raise matches (at most 100), or narrow with step or a longer text.`] : []),
    ...excerpts,
  ].join("\n");
}

/** A line cut to LINE characters around what was searched for. */
function excerpt(line: string, wanted: string): string {
  if (line.length <= LINE) return line;
  const at = Math.max(0, line.toLowerCase().indexOf(wanted));
  const from = Math.max(0, Math.min(at - 100, line.length - LINE));
  return `${from ? "…" : ""}${line.slice(from, from + LINE)}${from + LINE < line.length ? "…" : ""} (line of ${line.length} characters)`;
}
