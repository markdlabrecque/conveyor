// The proof of a security update, as its ticket's end comment shows it, pass or fail: the verdict and its reasons, every
// page with its result, the before and after pictures of each differing page, and what the update did and left. The
// pictures are uploaded where the tickets are. A picture that cannot be posted is named; the verdict never changes. Text
// too long for one comment goes on in numbered further comments, and a run reported again posts nothing twice.
import { checkPng, finals, redact, unpath, type CaptureOutput, type Event, type Forge, type RunRow, type SiteUpdateResult, type SiteVerdict, type TicketSource } from "@conveyor/kernel";
import { endText } from "./intake.ts";
import { UPLOAD_BUDGET_MS } from "./pictures.ts";

/** At most this many characters a comment: within GitLab's note limit and GitHub's 65,536. */
export const COMMENT_LIMIT = 60_000;

type Side = "before" | "after";
/** The pictures posted, and why each one that was not posted was not, by `pictureKey`. */
export interface SitePictures { urls: Map<string, string>; failed: Map<string, string> }
const pictureKey = (page: string, side: Side, n: number) => `${page}\n${side}\n${n}`;
const clean = (text: string) => unpath(redact(text));
const oneLine = (text: string) => clean(text).replace(/\s+/g, " ").trim().slice(0, 600);
/** A name or a version: secrets out, but kept whole, since a page's address looks like a path. */
const named = (text: string) => redact(String(text)).replace(/\s+/g, " ").slice(0, 200);

/** Whether the run came to a site verdict, pass or fail. */
export const siteRun = (events: Event[]): boolean => events.some((e) => e.type === "step.finished" && e.payload.kind === "site-verdict");

interface Judged { name: string; verdict: string; reason: string }
/** The outputs the proof is made of, read from the run's last result of each step. */
function outputsOf(events: Event[]) {
  const steps = finals(events).map((e) => ({ step: e.step!, kind: String(e.payload.kind ?? ""), output: e.payload.output as any }));
  const of = (kind: string) => steps.findLast((s) => s.kind === kind);
  const after = steps.findLast((s) => s.kind === "capture" && s.output?.compared)?.output as Partial<CaptureOutput> | undefined;
  const before = steps.findLast((s) => s.kind === "capture" && s.step === after?.compared)?.output as Partial<CaptureOutput> | undefined;
  const judged = steps.findLast((s) => s.kind === "agent" && Array.isArray(s.output?.pages) && s.output.pages.some((p: any) => p && "verdict" in p));
  return {
    update: of("site-update")?.output as Partial<SiteUpdateResult> | undefined, after, before,
    judge: (judged?.output.pages ?? []) as Judged[], verdict: of("site-verdict")?.output as SiteVerdict | undefined,
  };
}

/** The slices of each differing page, before and after. */
function differing(events: Event[]): { name: string; before: CaptureOutput["pages"][number]["pictures"]; after: CaptureOutput["pages"][number]["pictures"] }[] {
  const { after, before } = outputsOf(events);
  return (after?.pairs ?? []).filter((p) => p.differs).map((p) => ({
    name: p.name,
    before: before?.pages?.find((q) => q.name === p.name)?.pictures ?? [],
    after: after?.pages?.find((q) => q.name === p.name)?.pictures ?? [],
  }));
}

const listed = (items: string[]): string[] => (items.length ? items : ["- None."]);

/** The proof's lines, which go under the comment's headline. */
export function siteEvidence(events: Event[], pictures: SitePictures = { urls: new Map(), failed: new Map() }): string[] {
  const { update, after, before, judge, verdict } = outputsOf(events);
  const passed = verdict?.passed === true;
  const out = [
    `**Verdict: ${passed ? "Passed" : "Failed"}**`, "",
    ...(passed ? ["No page is materially different and nothing is still pending."] : listed([
      ...(verdict?.pages ?? []).map((p) => `- ${named(p.name)}: ${oneLine(p.reason)}`),
      ...(verdict?.pending ?? []).map((p) => `- ${named(p.name)}: ${named(p.version)} → ${p.offered === null ? "no version offered" : named(p.offered)}, ${oneLine(p.reason)}`),
    ])),
    "", "**Pages**", "",
    ...listed((after?.pairs ?? []).map((pair) => {
      const page = after?.pages?.find((p) => p.name === pair.name);
      const judged = judge.find((j) => j.name === pair.name);
      return [
        `- ${named(pair.name)} (\`${named(pair.path)}\`): ${pair.differs ? `differs, ${pair.reasons.map(oneLine).join("; ")}` : "same"}`,
        ...(judged ? [`judge: ${judged.verdict}, ${oneLine(judged.reason)}`] : []),
        `status ${page?.status ?? `none${page?.failed ? ` (${oneLine(page.failed)})` : ""}`}`,
        ...(page?.phpErrors.length ? [`PHP errors: ${page.phpErrors.map(oneLine).join(" | ")}`] : []),
      ].join("; ");
    })),
  ];
  const pairs = differing(events);
  if (pairs.length) out.push("", "**Before and after**", "");
  for (const page of pairs) {
    const cell = (side: Side, n: number) => {
      if (!page[side][n]) return "none";
      const url = pictures.urls.get(pictureKey(page.name, side, n));
      return url ? `![${named(page.name)} ${side} ${n + 1}](${url})` : `the ${side} picture ${n + 1} was not posted`;
    };
    const rows = Array.from({ length: Math.max(page.before.length, page.after.length) }, (_, n) => `| ${cell("before", n)} | ${cell("after", n)} |`);
    const failed = (["before", "after"] as const).flatMap((side) => page[side].flatMap((_, n) => {
      const why = pictures.failed.get(pictureKey(page.name, side, n));
      return why ? [`- The ${side} picture ${n + 1} of ${named(page.name)} was not posted: ${oneLine(why)}`] : [];
    }));
    out.push(`<details open><summary>${named(page.name)}</summary>`, "", "| Before | After |", "| --- | --- |", ...(rows.length ? rows : ["| none | none |"]), "", ...failed, ...(failed.length ? [""] : []), "</details>", "");
  }
  const hosts = (after?.pages ?? []).map((p) => {
    const all = [...new Set([...(before?.pages?.find((q) => q.name === p.name)?.hosts ?? []), ...p.hosts])];
    return all.length ? `- ${named(p.name)}: ${all.map(named).join(", ")}` : "";
  }).filter(Boolean);
  out.push(
    ...(pairs.length ? [] : [""]), "**Updates applied**", "",
    ...listed((update?.updated ?? []).map((u) => `- ${named(u.name)}: ${named(u.from)} → ${named(u.to)} (${named(u.via)})`)),
    "", "**Repairs**", "",
    ...listed((update?.repairs ?? []).map((r) => `- ${r.kind} ${named(r.name)}: ${named(r.from)} → ${named(r.to)}, ${oneLine(r.why)}`)),
    ...(update?.repairFiles?.length ? ["", `Files the repair changed: ${update.repairFiles.map(named).join(", ")}`] : []),
    "", "**Database upgrades**", "",
    ...listed((update?.databaseUpgrades ?? []).map((d) => `- ${named(d.name)}: ${d.ok ? "ok" : `failed, ${oneLine(d.output.split("\n")[0] ?? "")}`}`)),
    ...(update?.databaseUpgrades?.length ? ["", "Reverting the files does not undo database upgrades."] : []),
    "", "**Pending**", "",
    ...listed((update?.pending ?? []).map((p) => `- ${named(p.name)}: ${named(p.version)} → ${p.offered === null ? "no version offered" : named(p.offered)}, ${oneLine(p.reason)}`)),
    "", "**Outside constraints**", "",
    ...listed((update?.availableNotApplied ?? []).map((a) => `- ${named(a.name)}: ${named(a.version)}, ${named(a.latest)} available`)),
    "", "**Could not be checked**", "",
    ...listed((update?.unchecked ?? []).map((u) => `- ${oneLine(u)}`)),
    "", "**Hosts that did not load**", "",
    ...listed(hosts),
  );
  return out;
}

/** Room each part keeps for its "Continued" line and the key mark the tracker adds. */
const RESERVE = 160;

/**
 * The text cut at line ends into parts of at most `limit` characters, each after the first starting "Continued (k of n)".
 * A `<details>` block or a table is never cut unless it is longer than a part on its own.
 */
export function splitComment(text: string, limit = COMMENT_LIMIT): string[] {
  if (text.length <= limit - RESERVE) return [text];
  const room = Math.max(1, limit - RESERVE);
  // Units: a whole <details> block, a whole table, or one line.
  const units: string[][] = [];
  let depth = 0;
  for (const line of text.split("\n")) {
    const last = units.at(-1);
    const inTable = line.startsWith("|") && last?.at(-1)?.startsWith("|");
    if (depth > 0 || inTable) last!.push(line);
    else units.push([line]);
    depth += (line.match(/<details/g) ?? []).length - (line.match(/<\/details>/g) ?? []).length;
    depth = Math.max(0, depth);
  }
  const parts: string[] = [];
  let part = "";
  const add = (piece: string) => {
    const joined = part ? `${part}\n${piece}` : piece;
    if (joined.length <= room) return void (part = joined);
    if (part) parts.push(part);
    part = piece;
    // A line longer than a part on its own is cut where it must be.
    while (part.length > room) { parts.push(part.slice(0, room)); part = part.slice(room); }
  };
  for (const unit of units) {
    const whole = unit.join("\n");
    if (whole.length <= room) add(whole);
    else for (const line of unit) add(line);
  }
  if (part) parts.push(part);
  return parts.map((p, i) => (i === 0 ? p : `Continued (${i + 1} of ${parts.length})\n\n${p}`));
}

const safe = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80);

/** Uploads both sides of every slice of each differing page within the time budget; a failure is recorded, never thrown. */
async function uploadPictures(events: Event[], read: (artifact: string) => Promise<Buffer>, forge: { upload?: Forge["upload"] }, label: string, budgetMs: number): Promise<SitePictures> {
  const pictures: SitePictures = { urls: new Map(), failed: new Map() };
  const until = Date.now() + budgetMs;
  for (const page of differing(events)) {
    for (const side of ["before", "after"] as const) {
      for (const [n, ref] of page[side].entries()) {
        const key = pictureKey(page.name, side, n);
        let timer: NodeJS.Timeout | undefined;
        try {
          if (!forge.upload) throw new Error("this tracker has no way to hold pictures");
          const bytes = await read(ref.artifact);
          const checked = checkPng(bytes);
          if (!checked.ok) throw new Error(checked.reason);
          const left = until - Date.now();
          if (left <= 0) throw new Error("the time for uploads was used up");
          const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the upload was too slow")), left); });
          const name = `${safe(label)}-${safe(page.name)}-${side}-${n + 1}.png`;
          pictures.urls.set(key, (await Promise.race([forge.upload({ name, bytes }), late])).url);
        } catch (error) {
          pictures.failed.set(key, (error as Error).message.split("\n")[0]!.slice(0, 200));
        } finally {
          clearTimeout(timer);
        }
      }
    }
  }
  return pictures;
}

/** Posts a security update's end comment with its proof, once: a run whose comment is already there uploads and posts nothing. */
export async function postSiteEvidence(options: {
  source: TicketSource; upload: { upload?: Forge["upload"] }; ticket: string; run: RunRow; events: Event[];
  read: (artifact: string) => Promise<Buffer>; key: string; noun: string; mention?: string; limit?: number; budgetMs?: number;
}): Promise<void> {
  const { source, ticket, run, events, key } = options;
  if (await source.posted?.(ticket, key)) return;
  const pictures = await uploadPictures(events, options.read, options.upload, `${ticket}-${run.runId}`, options.budgetMs ?? UPLOAD_BUDGET_MS);
  const text = endText(run, events, options.noun, siteEvidence(events, pictures)) + (options.mention ?? "");
  const parts = splitComment(text, options.limit ?? COMMENT_LIMIT);
  for (const [i, part] of parts.entries()) await source.comment(ticket, part, i === 0 ? key : `${key}:part-${i + 1}`);
}
