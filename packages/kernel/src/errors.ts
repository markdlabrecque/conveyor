// What kind of error ended a step attempt. Only a passing error is worth trying
// again unchanged; the other classes need a different input, a person or time.
//   passing  the model's service (429, 529, 5xx), the network, a registry or a forge push: it passes by itself
//   limit    a limit was reached: the step's own (turns, minutes) or the subscription's usage limit
//            (which carries a resume time, and parks the run instead of failing it)
//   unreachable  no connection to the model's service: the run is parked and tried again with growing waits
//   invalid  the result did not match its schema
//   refused  the step did not run as defined: another model, a missing tool, an unreachable MCP server
//   engine   anything else: a defect or a command that fails the same way each time

export const ERROR_CLASSES = ["passing", "limit", "unreachable", "invalid", "refused", "engine"] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];

/** An error that knows its class. A backend that can tell throws this; others are read by `classify`. */
export class StepError extends Error {
  errorClass: ErrorClass;
  /** For a subscription usage limit: when it is expected to lift, in milliseconds since the epoch. */
  resumeAt?: number;
  /** Set when the step used up its turns, which says how long it worked and nothing about what it has left to spend. */
  limit?: "turns";
  usage?: unknown;
  transcript?: string;

  constructor(message: string, errorClass: ErrorClass, extra: { resumeAt?: number; limit?: "turns"; usage?: unknown; transcript?: string } = {}) {
    super(message);
    this.errorClass = errorClass;
    Object.assign(this, extra);
  }
}

/** What the sandbox's proxy says, before the connection's error, when it gets no answer from the model. proxy.mjs says it too. */
export const UNREACHABLE = "Conveyor could not reach the model";
const USAGE_LIMIT = /usage limit|hit your (?:\w+ )?limit|limit (?:reached|will reset)|out of extra usage/i;
const PASSING = [
  /\b(?:status|error|answered|HTTP|API Error:?)\s*:?\s*(?:429|529|5\d\d)\b/i,
  /\b(?:429|529|50[0-4])\s+(?:too many|overloaded|internal|bad gateway|service|gateway)/i,
  /overloaded|rate.?limit|too many requests|temporarily unavailable/i,
  /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed|network is unreachable/i,
  /could not resolve host|unable to access|early EOF|remote end hung up|connection (?:reset|refused|timed out)|TLS|SSL/i,
];

/** The time a usage-limit message names, as milliseconds, or null: an epoch after a bar, or a date. */
export function resetTime(text: string, now: number): number | null {
  const epoch = /\|\s*(\d{10,13})\b/.exec(text) ?? /\breset(?:s|_at)?\D{0,12}(\d{10,13})\b/i.exec(text);
  if (epoch) {
    const value = Number(epoch[1]);
    return value < 1e12 ? value * 1000 : value;
  }
  const date = /\b(\d{4}-\d\d-\d\dT[\d:.]+Z)\b/.exec(text);
  if (date) return Date.parse(date[1]!);
  const wait = /\b(?:in|after)\s+(\d+)\s*(second|minute|hour|s|m|h)/i.exec(text);
  if (wait) return now + Number(wait[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[wait[2]![0]!.toLowerCase() as "s" | "m" | "h"];
  return null;
}

export interface Classified { errorClass: ErrorClass; resumeAt?: number }

/** Reads an error's class: the one it carries, or what its message says. A message nobody recognises is an engine error. */
export function classify(error: unknown, now = Date.now()): Classified {
  const carried = error as Partial<StepError>;
  if (carried.errorClass) return { errorClass: carried.errorClass, ...(carried.resumeAt !== undefined && { resumeAt: carried.resumeAt }) };
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(UNREACHABLE)) return { errorClass: "unreachable" };
  if (/^timed out after /.test(message) || /\breached its limit of\b/.test(message)) return { errorClass: "limit" };
  if (USAGE_LIMIT.test(message)) return { errorClass: "limit", resumeAt: resetTime(message, now) ?? now + 3_600_000 };
  if (/does not match its schema|is still invalid/.test(message)) return { errorClass: "invalid" };
  if (PASSING.some((pattern) => pattern.test(message))) return { errorClass: "passing" };
  return { errorClass: "engine" };
}
