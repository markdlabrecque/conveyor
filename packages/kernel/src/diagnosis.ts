// Why a run ended failed or needing a person, and what to do about it, read from its journal events alone: the one
// place that words it, so a comment, the CLI and the tools all say the same, for old runs too. Readers never call a model:
// for a cause no rule knows, the engine asked the diagnoser once as the run ended, and its `run.diagnosed` answer is shown.
import { UNNAMED } from "./gates.ts";
import type { Event } from "./journal.ts";
import { redact } from "./rules.ts";
import { finals } from "./standing.ts";
import type { Json, Schema, Ticket } from "./types.ts";

/** At most 2 lines of each; a line is one sentence of at most `LINE_MAX` characters. */
export interface Diagnosis { what: string[]; fix: string[] }
export const LINE_MAX = 160;

/** The gates that ask a person about protected files the plan did not list; trackers/src/intake.ts names them too. */
const PROTECT_STEPS = ["protect", "protectCheck"];

interface Out {
  failures?: string[]; failingTests?: { gate: string; test: string }[]; blocking?: string[]; reason?: string; too_big?: unknown;
  missing_packages?: string[]; exitCode?: number; output?: string; rules?: { blocked?: string[]; findings?: { rule: string; mode: string; path: string; reason: string }[] };
}

/** What the rules read from the events. */
export interface Facts {
  run: string;
  project: string;
  state: "failed" | "needs_person";
  /** The run's own reason, as run.finished says it. */
  reason: string;
  /** Where it stopped, when the events say. */
  step: string | null;
  kind: string | null;
  /** The error of the step, or of the stage, that could not run. */
  error: string | null;
  errorClass: string | null;
  output: Out;
  /** The setup stage that failed. */
  stage: string | null;
  /** The gate that expired unanswered. */
  expired: string | null;
  /** The protected-files gate a person answered no at. */
  declined: string | null;
}

const first = (text: string | null | undefined): string => (text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";

/** The facts of a run that ended failed or needs_person after its last retry; null for any other. */
export function factsOf(events: Event[]): Facts | null {
  const retried = events.findLast((e) => e.type === "run.retried")?.seq ?? -1;
  const finished = events.findLast((e) => e.type === "run.finished" || e.type === "run.retried");
  if (finished?.type !== "run.finished" || !["failed", "needs_person"].includes(finished.payload.state)) return null;
  const p = finished.payload;
  const since = events.filter((e) => e.seq > retried);
  const records = finals(events);
  const broke = records.findLast((e) => e.payload.status === "error");
  const last = records.at(-1);
  const reason = String(p.reason ?? "");
  const named = /(?:step|at) "([^"]+)"|^"([^"]+)"/.exec(reason);
  const step = p.stopped?.step ?? broke?.step ?? named?.[1] ?? named?.[2] ?? last?.step ?? null;
  const stage = since.findLast((e) => e.type === "stage.finished" && e.payload.status !== "succeeded" && !e.payload.retrying);
  const failedStage = stage && first(stage.payload.error) && reason.includes(first(stage.payload.error)) ? stage : undefined;
  const errorEvent = broke && broke.step === step ? broke : undefined;
  const manifest = events.find((e) => e.type === "run.manifest")?.payload.manifest;
  return {
    run: events[0]?.runId ?? "",
    project: manifest?.project ?? "",
    state: p.state,
    reason,
    step: failedStage ? null : step,
    kind: (records.findLast((e) => e.step === step)?.payload.kind as string | undefined) ?? null,
    error: errorEvent?.payload.error ?? failedStage?.payload.error ?? (reason.startsWith("engine error: ") ? reason.slice(14) : null),
    errorClass: errorEvent?.payload.errorClass ?? failedStage?.payload.errorClass ?? p.errorClass ?? null,
    output: (p.stopped?.output ?? (last?.step === step ? last?.payload.output : null) ?? {}) as Out,
    stage: failedStage?.payload.stage ?? null,
    expired: since.findLast((e) => e.type === "gate.expired")?.step ?? null,
    declined: since.findLast((e) => e.type === "gate.answered" && e.payload.choice === "no" && PROTECT_STEPS.includes(e.step!))?.step ?? null,
  };
}

/** Local paths out: absolute ones, a home's and Windows ones. `redact()` takes the secrets. */
export const unpath = (text: string): string =>
  text.replace(/(?<![\w:/.~-])(?:~|\/[\w.@+-]+)(?:\/[^\s"'`),;:]*)+|\b[A-Za-z]:\\[^\s"'`),;]*/g, "…");

/** A line as it is shown: no secret or local path, one line of whitespace, cut at a word when it is over the limit. */
export function clean(text: string): string {
  const line = unpath(redact(text)).replace(/\s+/g, " ").trim();
  if (line.length <= LINE_MAX) return line;
  const space = line.lastIndexOf(" ", LINE_MAX - 1);
  return `${line.slice(0, space > LINE_MAX / 2 ? space : LINE_MAX - 1).replace(/[\s,;:.]+$/, "")}…`;
}

/** The agent the engine asks about a stop no rule knows, and the one answer it gives. */
export const DIAGNOSER = "diagnoser";
const lines = { type: "array", items: { type: "string" } };
export const DIAGNOSIS_SCHEMA: Schema = { type: "object", required: ["what", "fix"], properties: { what: lines, fix: lines } };
/** How much of the stopping step's output the diagnoser is given: its end. */
export const OUTPUT_TAIL = 8000;

const hidden = (text: string) => unpath(redact(text));
/**
 * All the diagnoser is given: the ticket's id and title, the stopping step, the run's reason, the step's error and the
 * last 8,000 characters of its output, each with secrets and local paths taken out.
 */
export function explainInput(f: Facts, ticket: Pick<Ticket, "id" | "title">): { [k: string]: Json } {
  const output = typeof f.output.output === "string" ? f.output.output : JSON.stringify(f.output);
  return {
    ticket: { id: ticket.id, title: hidden(ticket.title) },
    inputs: { step: f.step ?? f.stage ?? "(none)", reason: hidden(f.reason), error: hidden(f.error ?? "(none)"), output: hidden(output).slice(-OUTPUT_TAIL) },
  };
}

/** A model's answer as it is shown: secrets and paths out, at most 2 lines of each, cut to the limit; null when unusable. */
export function fitted(answer: unknown): Diagnosis | null {
  if (!answer || typeof answer !== "object") return null;
  const part = (v: unknown) => (typeof v === "string" ? [v] : Array.isArray(v) && v.every((l) => typeof l === "string") ? v as string[] : [])
    .map(clean).filter(Boolean).slice(0, 2);
  const { what, fix } = answer as { what?: unknown; fix?: unknown };
  const d = { what: part(what), fix: part(fix) };
  return d.what.length && d.fix.length ? d : null;
}

const at = (f: Facts) => f.step ? `"${f.step}"` : "The run";
const retry = (f: Facts, then = "Then run") => `${then} \`convey retry ${f.run}\`.`;
/** The actual error: the step's or stage's, what the step said, a failed command's last line, or else the run's reason. */
const said = (f: Facts) => first(f.error) || first(f.output.reason)
  || (typeof f.output.exitCode === "number" && f.output.exitCode !== 0 ? `exit code ${f.output.exitCode}${(f.output.output ?? "").trim() ? `, last line: ${(f.output.output ?? "").trim().split("\n").at(-1)!.trim()}` : ""}` : "")
  || first(f.reason);
const relabel = "add the `conveyor:ready` label again";
const rounds = (f: Facts) => {
  const n = /after (\d+) rounds/.exec(f.reason)?.[1];
  return n ? ` after ${n} rounds of fixes` : / the last fix changed nothing/.test(f.reason) ? ", and the last fix changed nothing" : "";
};
const RULE_FIX: { [rule: string]: string } = {
  "protected-path": "Say in the ticket to leave that file unchanged, or list it in the plan so approving it allows it.",
  "change-size": "Split the ticket, or raise the project's `maxLines` and `maxFiles` settings.",
  secret: "Take the secret out of the ticket and the code it builds on; a secret never belongs in the change.",
};

interface Rule {
  /** The run's reason names this cause, so it wins over the order. */
  names?: RegExp;
  make(f: Facts): Diagnosis | undefined;
}

/** In the order they are tried when the reason names none of them. */
const RULES: Rule[] = [
  { // An agent's own numbers for the whole work are over the project's limit.
    names: /too big for one change/,
    make: (f) => f.output.too_big || /too big for one change/.test(f.reason) ? {
      what: [`${at(f)} found the whole work too big for one change.`,
        ...[/too big for one change: ([^.]+)/.exec(f.reason)?.[1]].filter(Boolean).map((s) => `It is ${s}.`)],
      fix: ["Split the ticket into smaller tickets, and add the `conveyor:ready` label to each.", `Or raise the project's \`maxLines\` and \`maxFiles\` settings, and ${relabel}.`],
    } : undefined,
  },
  {
    names: /needs packages the run cannot install/,
    make: (f) => {
      const names = f.output.missing_packages?.length ? f.output.missing_packages.join(", ") : /cannot install: (.+)$/m.exec(f.reason)?.[1];
      return names ? {
        what: [`${at(f)} found the change needs packages no lockfile holds: ${names}.`, "A run has no network, so it cannot add them itself."],
        fix: ["Add those packages to the project's dependencies and lockfile on the target branch.", `Then ${relabel}.`],
      } : undefined;
    },
  },
  {
    names: /\(rule: /,
    make: (f) => {
      const rules = /\(rule: ([^)]+)\)/.exec(f.reason)?.[1]?.split(", ") ?? f.output.rules?.blocked ?? [];
      const declined = f.declined && [...rules, ...(f.output.failures ?? [])].some((r) => /(?:^|:)protected-path$/.test(r)) ? f.declined : null;
      if (!rules.length && !declined) return undefined;
      const finding = f.output.rules?.findings?.find((x) => x.mode === "block");
      return {
        what: [
          declined ? `A person answered no to protected files at "${declined}", and the change still touches them.` : `${at(f)} stopped on a blocking rule: ${rules.join(", ")}.`,
          ...(finding ? [`${finding.path.startsWith("(") ? "" : `${finding.path}: `}${finding.reason}.`] : []),
        ],
        fix: [RULE_FIX[declined ? "protected-path" : rules[0]!] ?? "Say in the ticket what that file may hold, or set the rule's mode in the project's `modes` setting.", retry(f)],
      };
    },
  },
  {
    make: (f) => {
      const gates = (f.output.failures ?? []).filter((g) => !g.startsWith("rule:"));
      if (!gates.length) return undefined;
      const test = f.output.failingTests?.find((t) => t.test !== UNNAMED);
      return {
        what: [`${at(f)} stopped: the gate${gates.length > 1 ? "s" : ""} ${gates.join(", ")} still fail${gates.length > 1 ? "" : "s"}${rounds(f)}.`,
          ...(test ? [`The first failing test, in ${test.gate}: ${test.test}.`] : [])],
        fix: [`Say more in the ticket about what ${test ? "that test" : "those gates"} should see, then run \`convey retry ${f.run}\`.`,
          "If it also fails without this change, fix it on the target branch first."],
      };
    },
  },
  {
    make: (f) => {
      const blocking = f.output.blocking ?? [];
      return blocking.length ? {
        what: [`${at(f)} stopped: the review left ${blocking.length} blocking finding${blocking.length > 1 ? "s" : ""}${rounds(f)}.`, `The first: ${first(blocking[0])}`],
        fix: [`Answer the finding in the ticket, or change the ticket so it no longer applies, then run \`convey retry ${f.run}\`.`],
      } : undefined;
    },
  },
  {
    make: (f) => f.expired ? {
      what: [`The gate "${f.expired}" was not answered before its timeout, so the run ended.`],
      fix: [`Run \`convey retry ${f.run}\` to ask again, and answer it on the ticket or with \`convey gate answer\`.`],
    } : undefined,
  },
  {
    names: /reached its limit of \d+ turns/,
    make: (f) => {
      const n = /reached its limit of (\d+) turns/.exec(`${f.error} ${f.reason}`)?.[1];
      return n ? {
        what: [`${at(f)} stopped: the agent used its limit of ${n} turns before it finished.`],
        fix: [`Run \`convey retry ${f.run}\`: the agent goes on from the files it left.`, "Or make the ticket smaller, or raise the agent's `limits.turns` in the factory."],
      } : undefined;
    },
  },
  {
    names: /reached its limit of \d+ minutes/,
    make: (f) => {
      const n = /reached its limit of (\d+) minutes/.exec(`${f.error} ${f.reason}`)?.[1];
      return n ? {
        what: [`${at(f)} stopped: the agent used its limit of ${n} minutes before it finished.`],
        fix: [`Run \`convey retry ${f.run}\` if it was slow by chance.`, "Or make the ticket smaller, or raise the agent's `limits.minutes` in the factory."],
      } : undefined;
    },
  },
  {
    names: /timed out after/,
    make: (f) => {
      const t = /timed out after (\S+)/.exec(`${f.error} ${f.reason}`)?.[1];
      return t ? {
        what: [`${at(f)} stopped: it ran longer than its timeout of ${t}.`],
        fix: [`Run \`convey retry ${f.run}\` if it was slow by chance.`, "Or raise that step's `timeout` in the workflow, or make the ticket smaller."],
      } : undefined;
    },
  },
  {
    names: /does not match its schema/,
    make: (f) => f.errorClass === "invalid" || /does not match its schema/.test(`${f.error} ${f.reason}`) ? {
      what: [`${at(f)} stopped: its result does not match the schema the workflow expects.`,
        `The problem: ${first(/schema: (.+)/.exec(f.error ?? f.reason)?.[1]) || said(f)}`],
      fix: [`Run \`convey retry ${f.run}\`, as an agent's next result often fits.`, "If it fails again, compare the step's `out` schema with what its prompt asks for."],
    } : undefined,
  },
  {
    make: (f) => f.errorClass === "refused" ? {
      what: [`${at(f)} did not run as defined: ${said(f)}`],
      fix: ["Check that the step's model, tools and MCP servers exist and answer; `convey validate` lists each server's tools.", retry(f)],
    } : undefined,
  },
  { // Sign-in, push or delivery refused: tried before network errors, as a refused push can read like one.
    make: (f) => {
      const text = `${f.error ?? ""} ${f.reason}`;
      const passing = f.errorClass === "passing" || f.errorClass === "unreachable";
      const refused = /\b(?:401|403)\b|denied|authenticat|unauthori[sz]ed|forbidden|bad credentials/i.test(text);
      if (f.kind === "agent" && refused) return {
        what: [`${at(f)} stopped: the model provider refused the agent's sign-in.`, `The error: ${said(f)}`],
        fix: ["Check the agent's credentials, such as the Claude token; `convey status` shows the sign-in.", retry(f)],
      };
      return (f.kind === "deliver" && !passing) || (refused && (f.kind === null || /git push|\bpush\b|forge/i.test(text)) && f.kind !== "command") ? {
        what: [`${at(f)} could not deliver: the forge refused the sign-in, the push or the change request.`, `The error: ${said(f)}`],
        fix: ["Check the forge token or app sign-in and that it may push to the repository; `convey status` shows the token.", retry(f)],
      } : undefined;
    },
  },
  {
    make: (f) => f.errorClass === "passing" || f.errorClass === "unreachable" ? {
      what: [`${at(f)} stopped on a network or service error that outlasted its retries.`, `The error: ${said(f)}`],
      fix: [`Run \`convey retry ${f.run}\` once the service answers again.`, "If it keeps failing, check the network and the service's status."],
    } : undefined,
  },
  {
    make: (f) => f.stage || (f.state === "failed" && /\b(?:image|provision\w*|docker|setup)\b/i.test(said(f))) ? {
      what: [`The environment could not be set up${f.stage ? ` at "${f.stage}"` : ""}.`, `The error: ${said(f)}`],
      fix: [`Run \`convey project check ${f.project || "<project>"}\` to try the image and setup on the base commit.`, retry(f, "Once it passes, run")],
    } : undefined,
  },
  {
    names: /^dependencies changed/,
    make: (f) => /^dependencies changed/.test(f.reason) ? {
      what: [`${at(f)} changed the project's dependencies, and the project's \`dependencies\` setting is \`stop\`.`, `It ${f.reason}.`],
      fix: ["Make that dependency change on the target branch, or set the project's `dependencies` to `fetch-only`.", `Then ${relabel}.`],
    } : undefined,
  },
  {
    names: /the workflow stops here/,
    make: (f) => /the workflow stops here/.test(f.reason) ? {
      what: [f.step ? `The workflow ends at "${f.step}" when that step ends this way.` : "The workflow ends the run at this point.", ...(f.output.reason ? [`It said: ${first(f.output.reason)}`] : [])],
      fix: [`Change the ticket to answer what it said, and ${relabel}.`],
    } : undefined,
  },
];

/**
 * What is said of a cause no rule knows: the step, the first line of the actual error, and general next steps.
 * Shown when the diagnoser was not asked, or gave no usable answer.
 */
export function fallback(f: Facts): Diagnosis {
  return {
    what: [`${f.step ? `The run stopped at "${f.step}"` : "The run stopped"}${f.state === "needs_person" ? " and needs a person" : ""}.`, `The error: ${said(f) || "none was recorded"}`],
    fix: ["Read the run's events, with the MCP tool `run_events` or on the run's page in `convey serve`.", retry(f, "Once the cause is fixed, run")],
  };
}

/** What the written rules say: one the run's reason names first, then the first in order; undefined for a cause none knows. */
export function ruled(f: Facts): Diagnosis | undefined {
  return RULES.filter((r) => r.names?.test(f.reason)).map((r) => r.make(f)).find(Boolean) ?? RULES.map((r) => r.make(f)).find(Boolean);
}

/** Why a run ended failed or needing a person, and what to do about it; null for any other end, or none yet. */
export function diagnose(events: Event[]): Diagnosis | null {
  const f = factsOf(events);
  if (!f) return null;
  const retried = events.findLast((e) => e.type === "run.retried")?.seq ?? -1;
  const told = events.findLast((e) => e.type === "run.diagnosed" && e.seq > retried);
  const made = ruled(f) ?? (told && fitted(told.payload)) ?? fallback(f);
  return { what: made.what.map(clean).filter(Boolean).slice(0, 2), fix: made.fix.map(clean).filter(Boolean).slice(0, 2) };
}

/** The lines as a comment (bold headings, the lines as a list) or as CLI and tool text (indented) shows them. */
export function diagnosisLines(d: Diagnosis, form: "bold" | "plain"): string[] {
  return form === "bold"
    ? ["**What happened**", "", ...d.what.map((l) => `- ${l}`), "", "**Possible fix**", "", ...d.fix.map((l) => `- ${l}`)]
    : ["  What happened", ...d.what.map((l) => `    ${l}`), "  Possible fix", ...d.fix.map((l) => `    ${l}`)];
}
