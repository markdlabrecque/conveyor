// Tells the owner's phone when a run the serving process drives needs a person or ends. Only `convey serve` uses it.
// Sending is kept apart from the run: it is never awaited by the journal's writer, and it never throws.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CATCH_UP, type Event, type JournalStore } from "@conveyor/kernel";

export interface NotifySettings { url: string; tokenFile: string }
export interface Notification { title: string; body: string; url?: string }
export interface RunFacts { project: string; ticket: string; title: string; workflow: string; issueUrl: string | null; polled: boolean }

const web = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

/** The settings in notify.json beside the credentials folder, or null: none given, none there, or not usable (one line). */
export function readNotifySettings(credentials: string | undefined, warn: (message: string) => void): NotifySettings | null {
  if (!credentials) return null;
  const path = join(dirname(resolve(credentials)), "notify.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    warn(`notify: ${path} is not usable: ${(error as Error).message}; notifications are off`);
    return null;
  }
  const off = (reason: string) => (warn(`notify: ${path} is not usable: ${reason}; notifications are off`), null);
  let parsed: { url?: unknown; tokenFile?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return off(`it is not JSON (${(error as Error).message})`);
  }
  if (!parsed || typeof parsed !== "object") return off("it is not an object");
  if (!web(parsed.url)) return off('"url" is not an http or https address');
  if (typeof parsed.tokenFile !== "string" || !parsed.tokenFile) return off('"tokenFile" is not a path');
  const tokenFile = parsed.tokenFile.startsWith("~/") ? join(homedir(), parsed.tokenFile.slice(2)) : parsed.tokenFile;
  return { url: parsed.url, tokenFile };
}

/** One POST, no retry, at most 10 s. A failure logs one line naming the reason, never the token. It never throws. */
export async function sendNotification(settings: NotifySettings, message: Notification, warn: (message: string) => void, fetchImpl: typeof fetch = fetch): Promise<void> {
  let token: string;
  try {
    token = (await readFile(settings.tokenFile, "utf8")).trim();
  } catch {
    return warn(`notify: the token file ${settings.tokenFile} cannot be read; nothing was sent`);
  }
  const body = {
    title: message.title.slice(0, 200), body: message.body.slice(0, 2000),
    ...(web(message.url) && message.url.length <= 1000 && { url: message.url }),
  };
  try {
    const answer = await fetchImpl(settings.url, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    await answer.body?.cancel().catch(() => {});
    if (answer.status !== 200) warn(`notify: ${settings.url} answered ${answer.status}`);
  } catch (error) {
    const name = (error as Error).name;
    if (name === "TimeoutError" || name === "AbortError") return warn(`notify: ${settings.url} did not answer within 10s`);
    const cause = (error as { cause?: Error }).cause;
    warn(`notify: ${settings.url} could not be reached: ${cause?.message ?? (error as Error).message}`.replaceAll(token, "<token>"));
  }
}

/**
 * Watches what is appended to this journal instance, and hands one notification to `send` per gate that waits for a
 * person and per run end that a person wants to hear of. The append is awaited as before; what follows it is not.
 */
export function watchRuns(store: JournalStore, options: {
  facts: (runId: string) => Promise<RunFacts>;
  send: (message: Notification) => Promise<void>;
  warn: (message: string) => void;
}): void {
  // Gates this process opened and has not yet told of: a restart starts with none, so it repeats nothing.
  const pending = new Set<string>();
  const key = (e: Event) => `${e.runId}:${e.step}:${e.payload.visit}`;
  const tell = async (runId: string, title: string, change?: string) => {
    const facts = await options.facts(runId);
    const url = change ?? facts.issueUrl ?? undefined;
    await options.send({ title, body: `${facts.project} ${facts.ticket}: ${facts.title}`, ...(url && { url }) });
  };
  const observe = async (event: Event): Promise<void> => {
    switch (event.type) {
      case "gate.opened":
        pending.add(key(event));
        return;
      case "gate.answered":
      case "gate.expired":
        pending.delete(key(event));
        return;
      case "run.waiting": {
        const opened = (await store.events(event.runId)).findLast((e) => e.type === "gate.opened");
        if (!opened || !pending.delete(key(opened))) return;
        if (!(await options.facts(event.runId)).polled) await tell(event.runId, "Conveyor: needs you");
        return;
      }
      case "ticket.asked": {
        const events = await store.events(event.runId);
        const given = events.some((e) => e.type === "ticket.fast" && e.step === event.step && e.payload.visit === event.payload.visit && e.payload.outcome === "given");
        if (!given) await tell(event.runId, "Conveyor: needs you");
        return;
      }
      case "run.finished": {
        const state = event.payload.state;
        if (state === "needs_person") return tell(event.runId, "Conveyor: needs you");
        if (state === "failed") return tell(event.runId, "Conveyor: run failed");
        if (state !== "delivered" || (await options.facts(event.runId)).workflow === CATCH_UP) return;
        const events = await store.events(event.runId);
        const change = (events.findLast((e) => e.type === "step.finished" && e.payload.kind === "deliver" && e.payload.status === "succeeded")
          ?.payload.output as { url?: unknown } | undefined)?.url;
        return tell(event.runId, "Conveyor: ready for review", typeof change === "string" ? change : undefined);
      }
    }
  };
  const append = store.append.bind(store);
  store.append = async (runId, event) => {
    const written = await append(runId, event);
    void observe(written).catch((error) => options.warn(`notify: ${written.runId} was not told: ${(error as Error).message}`));
    return written;
  };
}
