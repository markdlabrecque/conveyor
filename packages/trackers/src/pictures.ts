// The pictures of the browser step as a change request or a ticket shows them. Foundry checks each file is a PNG within
// the size cap, uploads it to the project from this computer, and writes the short section: the first page's desktop
// pair open, its phone pair folded, the rest for agents. A picture that cannot be posted is left out and said so; it
// never stops a delivery.
import { checkPng, type BrowserOutput, type Forge, type Picture } from "@foundry/kernel";

export interface Posted {
  /** A line for the list of facts, when there are no pictures to show or something to say beside them. */
  line: string;
  /** The "Before and after" section a person reads. */
  section: string[];
  /** What goes inside For agents: the other pages and the reasons. */
  agents: string[];
}

export const NO_PICTURES: Posted = { line: "", section: [], agents: [] };

const VIEW_TITLE = { desktop: "Desktop, 1280 px wide", phone: "Phone, 390 px wide" };

type Read = (artifact: string) => Promise<Buffer>;
type Upload = NonNullable<Forge["upload"]>;

/** All uploads of one delivery share this, well inside the delivery step's 5 minutes: a picture that is late is left out, never the branch. */
export const UPLOAD_BUDGET_MS = 90_000;

const safe = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80);

/** The browser step's last result as the text a delivery or a revision carries. */
export async function postPictures(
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
        if (left <= 0) throw new Error("the time for uploads was used up");
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the upload was too slow")), left); });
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
