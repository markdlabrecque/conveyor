// Tickets that wait for other tickets, of any project. The links live in the journal under the reserved run id
// `links`: a link is open from its `link.added` until a `link.removed` or `link.done`, and a new run of a waiting
// ticket does not start while any is open.
import { LINKS_RUN, type Event, type JournalStore } from "./journal.ts";
import { ticketMatches } from "./migrate-tickets.ts";
import { bothNames } from "./names.ts";
import { runKind } from "./standing.ts";
import { projectTicketNumber, ticketPrefixOf } from "./ticket-prefix.ts";
import type { Definitions } from "./types.ts";

export interface TicketRef {
  project: string;
  ticket: string;
}
export interface Link {
  blocked: TicketRef;
  blocker: TicketRef;
}

const refKey = (ref: TicketRef) => `${ref.project}\n${ref.ticket}`;
const linkKey = (link: Link) => `${refKey(link.blocked)}\n${refKey(link.blocker)}`;
const same = (a: TicketRef, b: TicketRef) => bothNames(a.project).includes(b.project) && a.ticket === b.ticket;

/** The links open after these events, in the order they were added. */
export function openLinks(events: Event[]): Link[] {
  const open = new Map<string, Link>();
  for (const e of events) {
    if (!e.type.startsWith("link.")) continue;
    const link: Link = { blocked: e.payload.blocked, blocker: e.payload.blocker };
    open.delete(linkKey(link));
    if (e.type === "link.added") open.set(linkKey(link), link);
  }
  return [...open.values()];
}

/** The tickets this one waits for while its links are open. */
export const waitsFor = (links: Link[], project: string, ticket: string): TicketRef[] =>
  links.filter((l) => bothNames(project).includes(l.blocked.project) && l.blocked.ticket === ticket).map((l) => l.blocker);

/** The one project with a GitHub or GitLab tracker that has this ticket, and the id as that project writes it. */
export function resolveTicket(definitions: Pick<Definitions, "projects">, id: string): TicketRef {
  const found = Object.values(definitions.projects).flatMap((p) => {
    const kind = p.tracker?.kind;
    const n = kind === "github" || kind === "gitlab" ? projectTicketNumber(id, p) : null;
    return n === null ? [] : [{ project: p.id, ticket: `${ticketPrefixOf(p)}-${n}` }];
  });
  if (!found.length) throw new Error(`no project with a GitHub or GitLab tracker has ticket "${id}"`);
  if (found.length > 1) throw new Error(`ticket "${id}" names a ticket in several projects: ${found.map((f) => f.project).join(", ")}`);
  return found[0]!;
}

/** What `convey link` and `ticket_link` add when the waiting ticket's run is under way. */
export const UNDER_WAY_NOTE = "Its run is cancelled at the next poll unless the blocker is already merged or closed.";

/** Whether a new run of this ticket has started and not finished: a link added now cancels it at the intake's next poll. */
export async function underWay(store: JournalStore, blocked: TicketRef): Promise<boolean> {
  for (const r of await store.runs()) {
    if (r.finishedAt !== null || runKind(r.workflow) !== "new" || !bothNames(blocked.project).includes(r.project) || !ticketMatches(r, blocked.ticket)) continue;
    if ((await store.events(r.runId)).some((e) => e.type === "run.started")) return true;
  }
  return false;
}

/** A path of waits from `from` to `to`, both ends included, or null. */
function path(links: Link[], from: TicketRef, to: TicketRef, seen = new Set<string>()): TicketRef[] | null {
  if (same(from, to)) return [from];
  seen.add(refKey(from));
  for (const link of links) {
    if (!same(link.blocked, from) || seen.has(refKey(link.blocker))) continue;
    const rest = path(links, link.blocker, to, seen);
    if (rest) return [from, ...rest];
  }
  return null;
}

/**
 * Makes `blockedId` wait for each of `blockerIds`. A self-link, a cycle, or a blocked ticket already delivered is
 * refused, and then nothing is recorded. Links already open are not recorded again.
 */
export async function addLinks(
  store: JournalStore, definitions: Pick<Definitions, "projects">, blockedId: string, blockerIds: string[], via: "cli" | "mcp",
): Promise<{ added: Link[]; already: Link[] }> {
  const blocked = resolveTicket(definitions, blockedId);
  const blockers = blockerIds.map((id) => resolveTicket(definitions, id));
  const open = openLinks(await store.events(LINKS_RUN));
  for (const blocker of blockers) if (same(blocked, blocker)) throw new Error(`${blocked.ticket} cannot wait for itself`);
  const newest = (await store.runs())
    .filter((r) => runKind(r.workflow) === "new" && bothNames(blocked.project).includes(r.project) && ticketMatches(r, blocked.ticket))
    .reduce<{ state: string; createdAt: number } | null>((a, r) => (!a || r.createdAt >= a.createdAt ? r : a), null);
  if (newest?.state === "delivered") throw new Error(`${blocked.ticket} is already delivered, so it cannot wait for another ticket`);
  const graph = [...open];
  const added: Link[] = [];
  const already: Link[] = [];
  for (const blocker of blockers) {
    const link = { blocked, blocker };
    if (graph.some((l) => same(l.blocked, blocked) && same(l.blocker, blocker))) {
      if (!added.some((l) => same(l.blocker, blocker))) already.push(link);
      continue;
    }
    const back = path(graph, blocker, blocked);
    if (back) throw new Error(`linking ${blocked.ticket} after ${blocker.ticket} would make a cycle: ${[blocked, ...back].map((r) => r.ticket).join(" → ")}`);
    graph.push(link);
    added.push(link);
  }
  for (const link of added) await store.append(LINKS_RUN, { type: "link.added", payload: { ...link, via } });
  return { added, already };
}

/** Takes off the open links of `blockedId` to each of `blockerIds`; an error when none of them is open. */
export async function removeLinks(
  store: JournalStore, definitions: Pick<Definitions, "projects">, blockedId: string, blockerIds: string[],
): Promise<Link[]> {
  const blocked = resolveTicket(definitions, blockedId);
  const blockers = blockerIds.map((id) => resolveTicket(definitions, id));
  const open = openLinks(await store.events(LINKS_RUN));
  const removed = open.filter((l) => same(l.blocked, blocked) && blockers.some((b) => same(l.blocker, b)));
  if (!removed.length) throw new Error(`${blocked.ticket} does not wait for ${blockers.map((b) => b.ticket).join(", ")}`);
  for (const link of removed) await store.append(LINKS_RUN, { type: "link.removed", payload: { blocked: link.blocked, blocker: link.blocker } });
  return removed;
}
