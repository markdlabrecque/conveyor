// The pictures of the browser step as a change request or a ticket shows them. Conveyor checks each file is a PNG within
// the size cap, uploads it to the project from this computer, and writes the short section: the first page's desktop
// pair open, its phone pair folded, the rest for agents. A picture that cannot be posted is left out and said so; it
// never stops a delivery.
import { checkPng, type BrowserOutput, type ChecksOutput, type Forge, type Picture } from "@conveyor/kernel";

export interface Posted {
  /** A line for the list of facts, when there are no pictures to show or something to say beside them. */
  line: string;
  /** The "Before and after" section a person reads. */
  section: string[];
  /** What goes inside For agents: the other pages and the reasons. */
  agents: string[];
  /** One line each for the ticket checks and the browser tests, for the list of facts. */
  facts?: string[];
  /** The points that are not met, and those that could not be checked, with why: said first, above the pictures. */
  open?: string[];
}

export const NO_PICTURES: Posted = { line: "", section: [], agents: [] };

const VIEW_TITLE = { desktop: "Desktop, 1280 px wide", phone: "Phone, 390 px wide" };

type Read = (artifact: string) => Promise<Buffer>;
type Upload = NonNullable<Forge["upload"]>;

/** All uploads of one delivery share this, well inside the delivery step's 5 minutes: a picture that is late is left out, never the branch. */
export const UPLOAD_BUDGET_MS = 90_000;

const safe = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80);

/**
 * What the browser tests and the ticket checks say: one line each for the list of facts, and the rest for agents. A check that
 * passes before the change is listed as already true and never counted as proof; an unstable one is listed and blocks nothing.
 */
export function checkText(output: BrowserOutput | null | undefined, checks: ChecksOutput | null | undefined): { facts: string[]; agents: string[]; open: string[] } {
  const facts: string[] = [];
  const agents: string[] = [];
  const tests = output?.tests;
  if (tests?.ran) {
    const { counts } = tests;
    facts.push(`Browser tests: ${counts.passed} passed, ${tests.failing.length} new failures${tests.preexisting.length ? `, ${tests.preexisting.length} already failing before` : ""}${tests.unstable.length ? `, ${tests.unstable.length} unstable` : ""}${tests.lost?.length ? `, ${tests.lost.length} not judged (the browser was lost)` : ""}.`);
    for (const f of tests.failing) agents.push(`Browser test failing now, passing before: ${f.test}${f.message ? ` (${f.message.split("\n")[0]!.slice(0, 200)})` : ""}`);
    for (const t of tests.preexisting) agents.push(`Browser test already failing before: ${t}`);
    for (const t of tests.unstable) agents.push(`Browser test unstable (failed once, then differed): ${t}`);
    for (const t of tests.lost ?? []) agents.push(`Browser test not judged, the browser was lost: ${t}`);
    if (tests.uncompared) agents.push("Browser tests: the old version's tests were not read, so no failure was charged to the change.");
  }
  const open: string[] = [];
  if (checks?.line) facts.push(`${checks.of === "points" ? "Ticket points" : "Ticket checks"}: ${checks.line.replace(/\.$/, "")}.`);
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  for (const [verdict, title] of [["not-met", "Not met"], ["could-not-check", "Could not check"]] as const) {
    const found = (checks?.points ?? []).filter((p) => p.verdict === verdict);
    if (found.length) open.push(`**${title}**`, "", ...found.map((p) => `- ${oneLine(p.text)}: ${oneLine(p.reason)}`), "");
  }
  for (const r of checks?.results ?? []) {
    const word = { proof: "fails before, passes after", "already-true": "already true before", failed: "failing", unstable: "unstable, blocks nothing", unchecked: "could not be checked" }[r.standing];
    const said = r.why || r.message.split("\n")[0]!.slice(0, 200);
    agents.push(`Ticket check ${r.name}${r.point ? ` (point ${r.point})` : ""}: ${word}${said ? ` (${said})` : ""}`);
  }
  for (const c of checks?.corrections ?? []) agents.push(`Ticket check ${c.name} was corrected: ${c.why} Both texts are in the run's artifacts, ${c.original} as written and ${c.corrected} as corrected.`);
  for (const f of checks?.faults ?? []) agents.push(`Ticket check, visual fault named: ${f}`);
  for (const m of output?.measured ?? []) agents.push(`Measured, new in this change: ${m.page} (${m.view}): ${m.detail}`);
  for (const note of checks?.notes ?? []) agents.push(`Ticket checks note: ${note.slice(0, 300)}`);
  return { facts, agents, open };
}

/** The browser step's last result as the text a delivery or a revision carries. */
export async function postPictures(
  output: BrowserOutput | null | undefined, read: Read, forge: { upload?: Upload }, label: string, options: { heading?: string; budgetMs?: number; checks?: ChecksOutput | null } = {},
): Promise<Posted> {
  const posted = await postPicturesOnly(output, read, forge, label, options);
  const extra = checkText(output, options.checks);
  if (!extra.facts.length && !extra.agents.length && !extra.open.length) return posted;
  return { ...posted, facts: extra.facts, open: extra.open, agents: [...posted.agents, ...extra.agents] };
}

async function postPicturesOnly(
  output: BrowserOutput | null | undefined, read: Read, forge: { upload?: Upload }, label: string, options: { heading?: string; budgetMs?: number } = {},
): Promise<Posted> {
  if (!output || output.outcome === "not-set") return NO_PICTURES;
  const agents: string[] = [];
  if (output.reason) agents.push(`Browser: ${output.reason.split("\n").join(" / ").slice(0, 600)}`);
  for (const note of output.notes ?? []) agents.push(`Browser note: ${note.slice(0, 300)}`);
  if (!output.pictures.length) return { line: output.line, section: [], agents };

  if (!forge.upload) {
    return { line: "Pictures of the change were taken, but this forge has no way to hold them.", section: [], agents };
  }
  const posted = new Map<Picture, { before?: string; after?: string }>();
  const until = Date.now() + (options.budgetMs ?? UPLOAD_BUDGET_MS);
  let spent = false; // Set when the timer fires: it can fire a moment before the clock reaches `until`.
  for (const picture of output.pictures) {
    const urls: { before?: string; after?: string } = {};
    for (const side of ["before", "after"] as const) {
      const ref = picture[side];
      if (!ref) continue;
      try {
        const bytes = await read(ref.artifact);
        const checked = checkPng(bytes);
        if (!checked.ok) throw new Error(checked.reason);
        const left = until - Date.now();
        if (spent || left <= 0) throw new Error("the time for uploads was used up");
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { spent = true; reject(new Error("the upload was too slow")); }, left); });
        try {
          urls[side] = (await Promise.race([forge.upload({ name: `${safe(label)}-${safe(picture.page)}-${picture.view}-${side}.png`, bytes }), late])).url;
        } finally {
          clearTimeout(timer);
        }
      } catch (error) {
        agents.push(`The ${side} picture of ${picture.page} (${picture.view}) was not posted: ${(error as Error).message.split("\n")[0]!.slice(0, 200)}`);
      }
    }
    posted.set(picture, urls);
  }

  const pair = (picture: Picture): string[] => {
    const urls = posted.get(picture)!;
    if (picture.state === "same") return ["No visible difference.", ""];
    const cell = (url: string | undefined, name: string) => (url ? `![${name}](${url})` : "not shown");
    return [
      ...(picture.caption ? [picture.caption, ""] : []),
      "| Before | After |", "| --- | --- |",
      `| ${picture.state === "after-only" ? (output.outcome === "base-failed" ? "The old version did not start." : "The old version gave no picture of this page.") : cell(urls.before, "Before")} | ${cell(urls.after, "After")} |`, "",
    ];
  };
  const pageBlock = (name: string, open: boolean): string[] => {
    const page = output.pages.find((p) => p.name === name);
    return [
      `**${page?.address ?? name}**`, "",
      ...(["desktop", "phone"] as const).flatMap((view) => {
        const picture = output.pictures.find((p) => p.page === name && p.view === view);
        if (!picture) return [];
        const folded = view === "phone" || !open;
        return [`<details${folded ? "" : " open"}><summary>${VIEW_TITLE[view]}</summary>`, "", ...pair(picture), "</details>", ""];
      }),
    ];
  };
  // The first page that shows a difference leads; a run where nothing differs says so in one line.
  const names = [...new Set(output.pictures.map((p) => p.page))];
  const lead = names.find((n) => output.pictures.some((p) => p.page === n && p.state !== "same")) ?? names[0]!;
  const heading = options.heading ?? "Before and after";
  const section = [`**${heading}**`, "", ...(output.line ? [output.line, ""] : []), ...pageBlock(lead, true)];
  for (const name of names.filter((n) => n !== lead)) agents.push("", ...pageBlock(name, false));
  return { line: "", section, agents };
}
