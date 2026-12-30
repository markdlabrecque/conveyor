// Which site project a ticket of a shared ticket repository is for: the repository its `Repo:` line names. The line
// is written by hand, so a plain or SSH address, a Markdown link and a bold key all name the same repository. Code
// decides, never a model.
import type { Project } from "@conveyor/kernel";
import { PROJECT_PATH } from "./gitlab.ts";

/** `Repo: x`, `Repository: x`, `**Repo:** x`, `**Repo**: x`, in any case, perhaps as a list item. */
const LINE = /^\s*(?:[-*+]\s+)?(\*\*|__)?(?:repo|repository)\s*(?::\s*\1|\1\s*:)[ \t]*(.*?)\s*$/i;

/** The value of each `Repo:` line of a ticket's description, in order. */
export const repoLines = (body: string): string[] =>
  body.split(/\r?\n/).map((line) => LINE.exec(line)?.[2] ?? "").filter(Boolean);

/** The lower-case `group/name` path a line's value names on this GitLab server, or null when it names none there. */
export function repoPathOf(value: string, server: string): string | null {
  const text = /^\[[^\]]*\]\(\s*<?([^)\s>]+)/.exec(value)?.[1] ?? /^<([^>\s]+)>/.exec(value)?.[1] ?? value.split(/\s/)[0]!;
  let host: string;
  let path: string;
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(text);
  if (scp) [host, path] = [scp[1]!, scp[2]!];
  else {
    try {
      const url = new URL(text);
      if (!["https:", "http:", "ssh:"].includes(url.protocol)) return null;
      [host, path] = [url.hostname, decodeURIComponent(url.pathname)];
    } catch { return null; }
  }
  let wanted: string;
  try { wanted = new URL(server).hostname; } catch { return null; }
  if (host.toLowerCase() !== wanted.toLowerCase()) return null;
  const found = path.split("/-/")[0]!.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
  return PROJECT_PATH.test(found) ? found : null;
}

export type RepoRefusal = "none" | "unknown" | "several";

/**
 * The project of those sharing `project`'s ticket repository that the ticket's `Repo:` lines name, or why there is
 * none: no line, a line naming no such project, or lines naming two of them.
 */
export function routeTicket(body: string, project: Project, projects: Project[], server: string): { to: Project } | { refuse: RepoRefusal; lines: string[] } {
  const shared = String(project.tracker?.ticketRepository ?? "").toLowerCase();
  const sharing = projects.filter((p) => p.tracker?.kind === "gitlab" && String(p.tracker.ticketRepository ?? "").toLowerCase() === shared);
  const lines = repoLines(body);
  if (!lines.length) return { refuse: "none", lines };
  const named = lines.map((line) => {
    const path = repoPathOf(line, server);
    return path === null ? undefined : sharing.find((p) => String(p.tracker?.repository ?? "").toLowerCase() === path);
  });
  if (named.some((p) => !p)) return { refuse: "unknown", lines };
  const ids = new Set(named.map((p) => p!.id));
  return ids.size > 1 ? { refuse: "several", lines } : { to: named[0]! };
}

/** The comment on a ticket of a shared ticket repository that names no one site project. */
export function repoRefusalText(reason: RepoRefusal, lines: string[], ticketRepository: string, server: string): string {
  const why = reason === "none" ? "its description has no `Repo:` line naming the site's repository."
    : reason === "unknown" ? "a `Repo:` line names no site project that takes tickets from here."
    : "its `Repo:` lines name more than one site project.";
  return [
    `Not started: ${why} Nothing was spent.`, "",
    ...lines.map((l) => `- Found: \`${l.replace(/`/g, "'")}\``),
    `- Add one line such as \`Repo: ${server.replace(/\/+$/, "")}/group/site\`, naming the site's repository on this server, and label the ticket again.`,
    `- Tickets in ${ticketRepository} go to the project whose repository that line names.`,
    "",
  ].join("\n");
}
