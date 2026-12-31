// The Now page: the tickets in progress across all projects, each at its station
// along one line. It draws what /api/now read; text reaches the page through
// textContent alone. Each ticket's number links to the ticket in its tracker. A
// waiting plan's "Review plan" opens it on the Plans page, the one place a plan is
// approved; the Plans tab shows while any plan waits, and approving goes back to Now.
// A Now card lists the tickets it waits for under After, one chip each with a dot in
// the blocker's tone, and says how many tickets wait on it; the Plans page shows neither.
// Pointing at, focusing or clicking a card in a chain lights every ticket before and
// after it on the line and dims the rest; the lit ticket outlives the timed redraw.
// A dropdown by the heading shows one project or all of them, saved in the browser's
// localStorage. Filtered, the cards, station counts, lead and belt cover that project
// alone, a line counts the hidden tickets that need a person, and the "usually" times,
// After chips, holds counts and lit chains still go by every ticket.
// A stopped card says what happened and a possible fix, as the server sent them.
import { diagnosisBlock } from "./diagnosis.js";

/** The plans waiting for approval, the longest wait first. */
export const pendingPlans = (tickets) => tickets.filter((t) => t.state === "plan" && t.plan).sort((a, b) => a.since - b.since);

/** The Plans tab: hidden unless a plan waits. */
export function plansTab(tickets) {
  const n = pendingPlans(tickets).length;
  return { hidden: n === 0, text: n ? `Plans (${n})` : "Plans" };
}

/** The run whose plan `#/plans/<runId>` points at, or null. */
export const planInHash = (hash) => /^#\/plans\/(.+)$/.exec(hash)?.[1] ?? null;

/** The ticket in its tracker, or null when its address is not known. */
export const ticketLink = (ticket) => ticket.issueUrl ?? null;

const STATIONS = ["In line", "Plan", "Your answer", "Build", "Check", "Review", "Pull request"];
/** The stations where the next move is a person's. */
const YOURS = [2, 6];
const YOUR_MOVE = ["plan", "question", "protected", "conflict", "checks", "pr"];
const WORKING = ["planning", "building", "checking", "reviewing", "delivering"];

/** Where the browser keeps the Now page's project. */
export const NOW_PROJECT_KEY = "conveyor-now-project";
/** The saved project, or "" (all projects), also when storage cannot be read. */
export function savedProject(storage) {
  try {
    return storage.getItem(NOW_PROJECT_KEY) ?? "";
  } catch {
    return "";
  }
}
/** Saves the project, or forgets it for "" (all projects); storage that fails is left alone. */
export function saveProject(storage, project) {
  try {
    if (project) storage.setItem(NOW_PROJECT_KEY, project);
    else storage.removeItem(NOW_PROJECT_KEY);
  } catch {}
}
/** The projects the dropdown lists, alphabetically: those with a ticket, and the chosen one. */
export const nowProjects = (tickets, chosen = "") => [...new Set([...tickets.map((t) => t.project), ...(chosen ? [chosen] : [])])].sort();
/** The tickets the page shows: all for "", otherwise the project's. */
export const shownTickets = (tickets, project = "") => (project ? tickets.filter((t) => t.project === project) : tickets);
/** How many tickets outside the chosen project need a person; 0 when all projects show. */
export const othersNeedingYou = (tickets, project = "") =>
  project ? tickets.filter((t) => t.project !== project && (YOUR_MOVE.includes(t.state) || t.state === "stop")).length : 0;
/** The line about them, or null when there are none. */
export const hiddenNote = (n) => (n > 0 ? `${count(n, "ticket")} in other projects ${n === 1 ? "needs" : "need"} you` : null);

function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.filter((c) => c !== null));
  return node;
}

function duration(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  return `${Math.floor(minutes / 1440)} d ${Math.floor((minutes % 1440) / 60)} h`;
}
/** One ticket's card and box. */
export const ticketKey = (ticket) => `${ticket.project}-${ticket.ticket}`;
/** The number on a ticket's box. */
export const boxLabel = (ticket) => /\d+$/.exec(ticket.ticket)?.[0] ?? ticket.ticket.slice(0, 4);
/** The colour of a ticket's card and box: stopped, yours, waiting on Conveyor, or ("") being worked on. */
export const boxTone = ({ state }) => (state === "stop" ? "stop" : YOUR_MOVE.includes(state) ? "yours" : ["line", "approved", "blocked", "held", "paused"].includes(state) ? "idle" : "");
/** A blocker's dot: stopped, a person's move, being built, or anything else idle. */
const AFTER_TONE = { stopped: "stop", "needs you": "yours", building: "working" };
const said = (tag, cls, words) => {
  const node = h(tag, { class: cls });
  node.textContent = words;
  return node;
};
/** What a ticket waits for and how many wait on it, or nulls. */
function waits(ticket) {
  const after = ticket.after?.length ? h("span", { class: "after" }, said("b", "heading", "After"),
    ...ticket.after.map((b) => h("span", { class: "chip" }, h("i", { class: `dot ${AFTER_TONE[b.state] ?? "idle"}`, "aria-hidden": "true" }), said("span", "", `${b.ticket} · ${b.state}`)))) : null;
  const holds = ticket.holds > 0 ? said("span", "holds", `${count(ticket.holds, "ticket")} ${ticket.holds === 1 ? "waits" : "wait"} on this`) : null;
  return [after, holds];
}
const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const named = (project) => project[0].toUpperCase() + project.slice(1);
const noun = (ticket) => (ticket.forge === "gitlab" ? "merge request" : "pull request");
const forge = (ticket) => (ticket.forge === "gitlab" ? "GitLab" : "GitHub");

const HELD = { cap: "Held by the daily cap", outage: "Model unreachable", links: "Waiting" };
/** Why a held ticket is held, from its cause; a plain "Held" when the cause is unknown. */
export const heldLabel = (ticket) => (Object.hasOwn(HELD, ticket.heldBy ?? "") ? HELD[ticket.heldBy] : "Held");

export function status(ticket) {
  const revising = ticket.revision === null ? "Working" : `Revision ${ticket.revision}`;
  if (WORKING.includes(ticket.state)) return revising;
  return {
    line: "In line", approved: "Approved, in line", blocked: "Waiting", held: heldLabel(ticket), plan: "Plan to approve", question: "A question",
    protected: "Protected file", stop: "Stopped", conflict: "Conflict", checks: "Failed checks", pr: "Open",
    paused: ticket.resumeAt ? `Paused until ${new Date(ticket.resumeAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "Paused",
  }[ticket.state];
}

/** Where a person makes their move, as [label, address, external]: the Plans page, the ticket or the change request. */
export function action(ticket) {
  const { state, issueUrl, change } = ticket;
  if (state === "plan") return ["Review plan", `#/plans/${ticket.runId}`, false];
  // A made-up ticket has no tracker or change request to open.
  if (ticket.demo) return null;
  if (state === "question" || state === "protected") return issueUrl && [`Answer on ${forge(ticket)}`, issueUrl, true];
  if (state === "stop") return issueUrl && ["Open ticket", issueUrl, true];
  if (!["conflict", "checks", "pr"].includes(state) || !change) return null;
  return [change.number ? `${named(noun(ticket))} #${change.number}` : `Open ${noun(ticket)}`, change.url, true];
}

/** The plans being approved from this page, and why one was not. */
const approving = new Set();
const refused = new Map();

/** Approves a waiting plan; on success goes back to Now and gives null, otherwise the server's reason. */
export async function approvePlan(ticket, { fetch, location }) {
  const response = await fetch("/api/approve", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: ticket.runId, plan: ticket.plan.id }) });
  if (response.ok) {
    // The next read of /api/now no longer has the plan.
    location.hash = "#/now";
    return null;
  }
  return (await response.json().catch(() => ({}))).error ?? `The server answered ${response.status}.`;
}

function approveButton(ticket, key) {
  const plan = ticket.plan.id;
  const button = h("button", { type: "button", id: `b-${key}`, "aria-label": `Approve the plan: ${ticket.title}` }, approving.has(plan) ? "Approving…" : "Approve");
  button.disabled = approving.has(plan);
  button.addEventListener("click", async () => {
    approving.add(plan);
    refused.delete(plan);
    button.disabled = true;
    button.textContent = "Approving…";
    let why;
    try {
      why = await approvePlan(ticket, { fetch, location });
    } catch (error) {
      why = error.message;
    }
    if (why === null) return;
    approving.delete(plan);
    refused.set(plan, why);
    button.disabled = false;
    button.textContent = "Approve";
    button.closest(".token").querySelector(".refused").textContent = why;
  });
  return button;
}

const list = (tag, cls, items, item = (text) => text) => h(tag, { class: cls }, ...items.map((text) => h("li", {}, item(text))));

/** The plan itself, to review before approving. */
function planText(plan) {
  return [
    h("p", { class: "summary" }, plan.summary),
    plan.steps.length ? list("ol", "steps", plan.steps) : null,
    h("b", { class: "heading" }, "Files"),
    plan.files.length ? list("ul", "files", plan.files, (file) => h("code", {}, file)) : h("span", { class: "none" }, "None"),
    h("b", { class: "heading" }, "Risks"),
    plan.risks.length ? list("ul", "risks", plan.risks) : h("span", { class: "none" }, "None"),
  ];
}

function token(ticket, { onPlans = false, active = false } = {}) {
  const key = ticketKey(ticket);
  const tone = boxTone(ticket) && ` ${boxTone(ticket)}`;
  const move = onPlans ? null : action(ticket);
  const id = `${named(ticket.project)} ${ticket.ticket}`;
  const url = ticketLink(ticket);
  const attributes = onPlans ? { class: `token${tone}${active ? " active" : ""}`, id: `p-${ticket.runId}`, ...(active ? { "aria-current": "true" } : {}) } : { class: `token${tone}`, "data-key": key };
  return h("div", attributes,
    url ? h("a", { class: "id", href: url, target: "_blank", rel: "noreferrer", "aria-label": `${id} in the tracker` }, id) : h("span", { class: "id" }, id),
    onPlans || ticket.demo ? h("span", { class: "title" }, ticket.title || ticket.ticket) : h("a", { class: "title", id: `t-${key}`, href: `#/runs/${ticket.runId}` }, ticket.title || ticket.ticket),
    h("span", { class: "status" }, `${status(ticket)} · ${duration(Date.now() - ticket.since)}`),
    ...(onPlans ? [] : waits(ticket)),
    !onPlans && ticket.state === "stop" ? diagnosisBlock(ticket.diagnosis) : null,
    // A ticket's own buttons and links go here.
    move ? h("span", { class: "acts" }, h("a", { id: `a-${key}`, href: move[1], ...(move[2] ? { target: "_blank", rel: "noreferrer" } : {}), "aria-label": `${move[0]}: ${ticket.title}` }, move[0])) : null,
    ...(onPlans && ticket.plan ? [
      ticket.approve?.allows.length ? h("span", { class: "allows" }, `Approving also allows these protected files: ${ticket.approve.allows.join(", ")}`) : null,
      h("span", { class: "acts" }, approveButton(ticket, key)),
      h("span", { class: "refused", role: "alert" }, refused.get(ticket.plan.id) ?? ""),
      ...planText(ticket.plan),
    ] : []));
}

/** The page's heading, marked while demo mode is on. */
const heading = (text, demo) => h("h2", {}, text, demo ? h("span", { class: "demo-badge" }, "Demo") : null);
const DEMO_LEAD = "Demo mode: these tickets are made up; no real work is under way. ";

/** `key` and every ticket on the line it waits for or that waits on it, both followed through. */
export function chainOf(tickets, key) {
  const on = new Map(tickets.map((t) => [ticketKey(t), t]));
  const chain = new Set([key]);
  const walk = (next) => {
    for (let todo = [key]; todo.length;) {
      for (const k of next(todo.pop())) if (on.has(k) && !chain.has(k)) (chain.add(k), todo.push(k));
    }
  };
  walk((k) => (on.get(k)?.after ?? []).map(ticketKey));
  walk((k) => tickets.filter((t) => t.after?.some((b) => ticketKey(b) === k)).map(ticketKey));
  return chain;
}

/** The ticket whose chain is lit, kept across redraws. */
let lit = null;
function light(cards, tickets, key) {
  lit = key;
  const chain = key === null ? null : chainOf(tickets, key);
  for (const [k, node] of cards) {
    node.classList.toggle("lit", !!chain?.has(k));
    node.classList.toggle("dim", !!chain && !chain.has(k));
  }
}

/** The Now page for one project, or all of them for ""; `onPick` is told the project chosen in the dropdown. */
export function nowPage({ tickets: every, usual, lastMerged, demo }, { project = "", onPick = () => {} } = {}) {
  const tickets = shownTickets(every, project);
  const merged = lastMerged && (!project || lastMerged.project === project)
    ? `The last ticket, ${named(lastMerged.project)} ${lastMerged.ticket}, was merged ${duration(Date.now() - lastMerged.at)} ago. ` : "";
  const lead = tickets.length
    ? `${count(tickets.length, "ticket")}${project ? "" : ` in ${count(new Set(tickets.map((t) => t.project)).size, "project")}`}. The orange stops are yours; a merged ticket leaves the line.`
    : `${merged}A ticket appears here as soon as Conveyor takes it.`;
  const cards = new Map();
  const stations = STATIONS.map((name, station) => {
    // The longest wait first.
    const here = tickets.filter((t) => t.station === station).sort((a, b) => a.since - b.since);
    const typical = usual[station] === null || usual[station] === undefined ? null : h("span", {}, `usually ${duration(usual[station])}`);
    const node = h("div", { class: `station${YOURS.includes(station) ? " yours" : ""}${here.length ? "" : " empty"}` },
      h("div", { class: "name" }, h("b", {}, name, here.length ? h("em", {}, String(here.length)) : null), typical),
      ...here.map((t) => {
        const node = token(t);
        cards.set(ticketKey(t), node);
        return node;
      }));
    // Down the page, the station is at least as tall as its boxes.
    node.style.setProperty("--boxes", String(Math.min(here.length, 3)));
    return node;
  });
  for (const t of tickets) {
    if (!t.after?.length && !(t.holds > 0)) continue;
    const key = ticketKey(t);
    const node = cards.get(key);
    // The id lets the page put keyboard focus back after a redraw.
    node.setAttribute("tabindex", "0");
    node.setAttribute("id", `k-${key}`);
    const on = () => light(cards, every, key);
    const off = () => light(cards, every, null);
    for (const type of ["mouseenter", "focusin", "click"]) node.addEventListener(type, on);
    node.addEventListener("mouseleave", off);
    node.addEventListener("focusout", (event) => {
      if (node.isConnected === false || (event.relatedTarget && node.contains?.(event.relatedTarget))) return;
      off();
    });
  }
  // Only a redraw of a Now page that still shows the lit card keeps it; coming back from another page starts clear.
  if (lit !== null && !document.querySelector?.(`[data-key="${lit}"]`)) lit = null;
  if (lit !== null) light(cards, every, cards.has(lit) ? lit : null);
  const select = h("select", { id: "now-project", "aria-label": "Project" },
    h("option", { value: "" }, "All projects"), ...nowProjects(every, project).map((p) => h("option", { value: p }, named(p))));
  select.value = project;
  select.addEventListener("change", () => onPick(select.value));
  const note = hiddenNote(othersNeedingYou(every, project));
  return [
    h("div", { class: "now-head" }, heading(project ? `Tickets in progress in ${named(project)}` : "Tickets in progress across all projects", demo), select),
    tickets.length ? null : h("p", { class: "nothing" }, project ? `Nothing is in progress in ${named(project)}` : "Nothing is in progress"),
    h("p", { class: "lead" }, `${demo ? DEMO_LEAD : ""}${lead}`),
    note === null ? null : said("p", "now-note", note),
    h("div", { class: "line" }, ...stations),
  ].filter(Boolean);
}

export function plansPage({ tickets, demo }, activeRunId = null) {
  const pending = pendingPlans(tickets);
  if (!pending.length) {
    return [heading("Plans waiting for approval", demo),
      h("p", { class: "nothing" }, "No plan waits for approval."),
      h("p", { class: "lead" }, h("a", { href: "#/now" }, "See the tickets in progress"))];
  }
  return [
    heading("Plans waiting for approval", demo),
    h("p", { class: "lead" }, `${count(pending.length, "plan")} waiting, the longest wait first. Approving starts the build and goes back to Now.`),
    h("div", { class: "plans" }, ...pending.map((t) => token(t, { onPlans: true, active: t.runId === activeRunId }))),
  ];
}
