// The Now page: the tickets in progress across all projects, each at its station
// along one line. It draws what /api/now read; text reaches the page through
// textContent alone. It links out, and offers one thing to do: approving a waiting
// plan, to a person the server says may. The Plans page lists just those plans, and
// its tab shows only while there is one.

/** The plans this visitor may approve, the longest wait first. */
export const pendingPlans = (tickets) => tickets.filter((t) => t.approve).sort((a, b) => a.since - b.since);

/** The Plans tab: hidden unless a plan waits for this visitor. */
export function plansTab(tickets) {
  const n = pendingPlans(tickets).length;
  return { hidden: n === 0, text: n ? `Plans (${n})` : "Plans" };
}

const STATIONS = ["In line", "Plan", "Your answer", "Build", "Check", "Review", "Pull request"];
/** The stations where the next move is a person's. */
const YOURS = [2, 6];
const YOUR_MOVE = ["plan", "question", "protected", "conflict", "checks", "pr"];
const WORKING = ["planning", "building", "checking", "reviewing", "delivering"];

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
const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const named = (project) => project[0].toUpperCase() + project.slice(1);
const noun = (ticket) => (ticket.forge === "gitlab" ? "merge request" : "pull request");
const forge = (ticket) => (ticket.forge === "gitlab" ? "GitLab" : "GitHub");

function status(ticket) {
  const revising = ticket.revision === null ? "Working" : `Revision ${ticket.revision}`;
  if (WORKING.includes(ticket.state)) return revising;
  return {
    line: "In line", approved: "Approved, in line", held: "Held by the daily cap", plan: "Plan to approve", question: "A question",
    protected: "Protected file", stop: "Stopped", conflict: "Conflict", checks: "Failed checks", pr: "Open",
    paused: ticket.resumeAt ? `Paused until ${new Date(ticket.resumeAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "Paused",
  }[ticket.state];
}

/** Where a person makes their move: on the ticket or on the change request. */
function action(ticket) {
  const { state, issueUrl, change } = ticket;
  if (state === "plan") return issueUrl && [`Approve on ${forge(ticket)}`, issueUrl];
  if (state === "question" || state === "protected") return issueUrl && [`Answer on ${forge(ticket)}`, issueUrl];
  if (state === "stop") return issueUrl && ["Open ticket", issueUrl];
  if (!["conflict", "checks", "pr"].includes(state) || !change) return null;
  return [change.number ? `${named(noun(ticket))} #${change.number}` : `Open ${noun(ticket)}`, change.url];
}

/** The plans being approved from this page, and why one was not. */
const approving = new Set();
const refused = new Map();

function approveButton(ticket, key) {
  if (!ticket.approve) return null;
  const { plan } = ticket.approve;
  const button = h("button", { type: "button", id: `b-${key}`, "aria-label": `Approve the plan: ${ticket.title}` }, approving.has(plan) ? "Approving…" : "Approve");
  button.disabled = approving.has(plan);
  button.addEventListener("click", async () => {
    approving.add(plan);
    refused.delete(plan);
    button.disabled = true;
    button.textContent = "Approving…";
    try {
      const response = await fetch("/api/approve", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: ticket.runId, plan }) });
      // The next read shows the ticket in line.
      if (response.ok) return;
      throw new Error((await response.json()).error);
    } catch (error) {
      approving.delete(plan);
      refused.set(plan, error.message);
      button.disabled = false;
      button.textContent = "Approve";
      button.closest(".token").querySelector(".refused").textContent = error.message;
    }
  });
  return button;
}

function token(ticket) {
  const key = `${ticket.project}-${ticket.ticket}`;
  const tone = ticket.state === "stop" ? " stop" : YOUR_MOVE.includes(ticket.state) ? " yours" : ["line", "approved", "held", "paused"].includes(ticket.state) ? " idle" : "";
  const move = action(ticket);
  return h("div", { class: `token${tone}` },
    h("span", { class: "id" }, `${named(ticket.project)} ${ticket.ticket}`),
    h("a", { class: "title", id: `t-${key}`, href: `#/runs/${ticket.runId}` }, ticket.title || ticket.ticket),
    h("span", { class: "status" }, `${status(ticket)} · ${duration(Date.now() - ticket.since)}`),
    // A ticket's own buttons and links go here.
    ticket.approve?.allows.length ? h("span", { class: "allows" }, `Approving also allows these protected files: ${ticket.approve.allows.join(", ")}`) : null,
    move ? h("span", { class: "acts" }, h("a", { id: `a-${key}`, href: move[1], target: "_blank", rel: "noreferrer", "aria-label": `${move[0]}: ${ticket.title}` }, move[0]), approveButton(ticket, key)) : null,
    ticket.approve ? h("span", { class: "refused", role: "alert" }, refused.get(ticket.approve.plan) ?? "") : null);
}

export function nowPage({ tickets, usual, lastMerged }) {
  const merged = lastMerged
    ? `The last ticket, ${named(lastMerged.project)} ${lastMerged.ticket}, was merged ${duration(Date.now() - lastMerged.at)} ago. ` : "";
  const lead = tickets.length
    ? `${count(tickets.length, "ticket")} in ${count(new Set(tickets.map((t) => t.project)).size, "project")}. The orange stops are yours; a merged ticket leaves the line.`
    : `${merged}A ticket appears here as soon as Foundry takes it.`;
  const stations = STATIONS.map((name, station) => {
    // The longest wait first.
    const here = tickets.filter((t) => t.station === station).sort((a, b) => a.since - b.since);
    const typical = usual[station] === null || usual[station] === undefined ? null : h("span", {}, `usually ${duration(usual[station])}`);
    return h("div", { class: `station${YOURS.includes(station) ? " yours" : ""}${here.length ? "" : " empty"}` },
      h("div", { class: "dot" }, h("i", {}, here.length ? String(here.length) : "")),
      h("div", { class: "name" }, h("b", {}, name), typical),
      ...here.map(token));
  });
  return [
    h("h2", {}, "Tickets in progress across all projects"),
    tickets.length ? null : h("p", { class: "nothing" }, "Nothing is in progress"),
    h("p", { class: "lead" }, lead),
    h("div", { class: "line" }, h("div", { class: "loop", "aria-hidden": "true" }, h("span", {}, "a revision goes back to Build")), ...stations),
  ].filter(Boolean);
}

export function plansPage({ tickets }) {
  const pending = pendingPlans(tickets);
  if (!pending.length) {
    return [h("h2", {}, "Plans waiting for your approval"),
      h("p", { class: "nothing" }, "No plan waits for your approval."),
      h("p", { class: "lead" }, h("a", { href: "#/now" }, "See the tickets in progress"))];
  }
  return [
    h("h2", {}, "Plans waiting for your approval"),
    h("p", { class: "lead" }, `${count(pending.length, "plan")} you may approve, the longest wait first. Approving starts the build.`),
    h("div", { class: "plans" }, ...pending.map(token)),
  ];
}
