// Demo mode: made-up tickets in progress, so the Now and Plans pages look busy without
// real work. Every title, number, plan, question and usual time here is made up on
// purpose, and shown only when `convey serve --demo` is on. Nothing is written to the
// journal or a tracker, and no run is started. Two made-up chains show tickets waiting
// on others: three in a row (across two projects when there are two), and one blocked
// behind a stopped ticket.
import type { Link } from "@conveyor/kernel";
import { chains, STATIONS, STEP_STATIONS, type Now, type NowState, type NowTicket } from "./now.ts";

/** Made-up titles that read like real tickets. Demo content only. */
export const DEMO_TITLES = [
  "Fix duplicate rows in the CSV export",
  "Add retry with backoff to the webhook sender",
  "Show the last sync time on the dashboard",
  "Trim whitespace from email addresses at sign-up",
  "Paginate the audit log API",
  "Keep the sidebar collapsed after a reload",
  "Handle daylight saving time in the weekly report",
  "Return 404 instead of 500 for a missing invoice",
  "Add a dark theme to the settings page",
  "Speed up the search index rebuild",
  "Remove the deprecated v1 billing endpoint",
  "Validate the postcode before saving an address",
  "Log the request id with every error",
  "Sort the project list by last activity",
  "Allow uploading PNG avatars up to 5 MB",
  "Fix the broken link in the password reset email",
  "Cache the exchange rates for an hour",
  "Make the date picker start on Monday",
  "Add an index on orders.customer_id",
  "Stop sending reminders for cancelled bookings",
  "Show a warning before deleting a shared folder",
  "Upgrade the image resizer to the new library",
  "Escape quotes in exported report names",
  "Add keyboard shortcuts to the review screen",
  "Count only active users in the seat limit",
  "Explain the rate limit in the 429 response",
  "Retry failed payouts the next morning",
  "Fill in the country from the browser's locale",
  "Fix the off-by-one in the monthly usage chart",
  "Let admins export the member list",
] as const;

/** Example projects, not taken for real ones. */
export const DEMO_LEFT_OUT = ["sample", "pilot"];

/** The states a ticket at each station may be in. */
const STATES: NowState[][] = [["line", "held"], ["planning"], ["plan", "question"], ["building"], ["checking"], ["reviewing"], ["pr", "checks"]];
const MINUTE = 60_000;
/** Made-up middle times at each station. */
const USUAL = [6, 14, 95, 22, 11, 9, 240].map((m) => m * MINUTE);
const COUNT = 8;

/** The made-up tickets in progress under `projects`, at random stations. */
export function demoNow(projects: string[], random: () => number = Math.random, at = Date.now()): Now {
  const real = projects.filter((p) => !DEMO_LEFT_OUT.includes(p));
  if (!real.length) return { tickets: [], usual: STATIONS.map(() => null), lastMerged: null, demo: true };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const titles: string[] = [...DEMO_TITLES];
  const used = new Set<string>();
  const make = (i: number, project: string, station: number, state: NowState, step?: string | null): NowTicket => {
    const title = titles.splice(Math.floor(random() * titles.length), 1)[0]!;
    let key: string;
    do key = `${project.slice(0, 3).toUpperCase()}-${100 + Math.floor(random() * 900)}`; while (used.has(`${project}/${key}`));
    used.add(`${project}/${key}`);
    const steps = Object.keys(STEP_STATIONS).filter((s) => STEP_STATIONS[s] === station);
    step ??= station === 0 ? null : state === "plan" ? "approve" : state === "question" ? "clarify" : pick(steps);
    const since = at - Math.round((2 + random() * 180) * MINUTE);
    const ticket: NowTicket = {
      project, ticket: key, title, state, station, step,
      revision: null, runId: `demo-${i}`, startedAt: since - Math.round(random() * 240 * MINUTE), since, resumeAt: null,
      text: null, forge: null, issueUrl: null, change: null, demo: true, after: [], holds: 0,
    };
    if (state === "plan") {
      const summary = `${title}, with a test that shows it.`;
      ticket.text = summary;
      ticket.plan = {
        id: `demo-${i}`, summary, risks: [],
        steps: ["Find where it happens and write a failing test", "Make the change", "Run the tests and tidy up"],
        files: ["src/handler.ts", "test/handler.test.ts"],
      };
    }
    if (state === "held") {
      ticket.heldBy = "cap";
      ticket.text = "daily cap reached (made up)";
    }
    if (state === "question") ticket.text = `Should "${title}" apply to existing records as well, or only to new ones?`;
    return ticket;
  };
  const tickets = Array.from({ length: COUNT }, (_, i): NowTicket => {
    const project = pick(real);
    const station = Math.floor(random() * STATIONS.length);
    return make(i, project, station, pick(STATES[station]!));
  });
  // The made-up chains: head, middle and tail in a row; and one blocked behind a stopped ticket.
  const head = make(COUNT, real[0]!, 3, "building", "implement");
  const middle = make(COUNT + 1, real[1 % real.length]!, 0, "blocked");
  const tail = make(COUNT + 2, real[0]!, 0, "blocked");
  const stopped = make(COUNT + 3, pick(real), 3, "stop", "implement");
  stopped.text = "Tests failed after two fix rounds.";
  // A made-up diagnosis, worded the way the ticket comment words a real one.
  stopped.diagnosis = {
    what: ["\"implement\" stopped: the gate verify still fails after 2 rounds of fixes.", "The first failing test, in verify: slug keeps accents."],
    fix: ["Say more in the ticket about what that test should see, then run `convey retry`.", "If it also fails without this change, fix it on the target branch first."],
  };
  const behind = make(COUNT + 4, pick(real), 0, "blocked");
  tickets.push(head, middle, tail, stopped, behind);
  const ref = (t: NowTicket) => ({ project: t.project, ticket: t.ticket });
  const links: Link[] = [[middle, head], [tail, middle], [behind, stopped]].map(([blocked, blocker]) => ({ blocked: ref(blocked!), blocker: ref(blocker!) }));
  return { tickets: chains(tickets, links).sort((a, b) => a.since - b.since), usual: USUAL, lastMerged: null, demo: true };
}
