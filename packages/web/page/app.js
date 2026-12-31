// Draws what the server read. Text reaches the page through textContent alone.
// The Now and Plans pages are in now.js, the Metrics page in metrics.js, the Workflows page in workflows.js, the Event Log in events.js.
import { advance, busy, cardPlaces, glide, mount, stop } from "./belt.js";
import { metricsPage, metricsQuery } from "./metrics.js";
import { nowPage, planInHash, plansPage, plansTab, savedProject, saveProject, shownTickets } from "./now.js";
import { diagnosisBlock } from "./diagnosis.js";
import { eventsPage, placeDays } from "./events.js";
import { enter } from "./polish.js";
import { place, recalled, remember } from "./scroll.js";
import { workflowsPage } from "./workflows.js";

const main = document.getElementById("main");
const problem = document.getElementById("problem");

function el(tag, attributes = {}, ...children) {
  const svg = ["svg", "g", "rect", "text", "path", "defs", "marker", "title"].includes(tag);
  const node = svg ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.filter((c) => c !== null));
  return node;
}

const table = (head, rows) => el("div", { class: "scroll" }, el("table", {},
  el("thead", {}, el("tr", {}, ...head.map((h) => el("th", {}, h)))),
  el("tbody", {}, ...rows.map((row) => el("tr", {}, ...row.map((cell) => el("td", {}, cell)))))));
const state = (name) => el("span", { class: name.replaceAll(" ", "-") }, name.replace("_", " "));
const short = (commit) => (commit === null || commit === "unpinned" ? "unpinned" : commit.slice(0, commit.startsWith("folder-") ? 19 : 12));
const seconds = (ms) => `${Math.max(0, Math.round(ms / 1000))}s`;

const W = 180, H = 66, GX = 48, GY = 34, PAD = 8;

function graph(view) {
  const at = new Map(view.graph.nodes.map((n) => [n.id, { x: PAD + n.col * (W + GX), y: PAD + n.row * (H + GY) }]));
  const width = Math.max(...[...at.values()].map((p) => p.x)) + W + PAD;
  const height = Math.max(...[...at.values()].map((p) => p.y)) + H + PAD;
  const svg = el("svg", { class: "graph", width, height, viewBox: `0 0 ${width} ${height}`, role: "img",
    "aria-label": `Step graph of workflow ${view.run.workflow}` });
  svg.append(el("defs", {}, el("marker", { id: "arrow", viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 8, markerHeight: 8, orient: "auto" },
    el("path", { d: "M0 0L8 4L0 8z" }))));
  for (const edge of view.graph.edges) {
    const a = at.get(edge.from), b = at.get(edge.to);
    let d, label;
    if (edge.type === "back") {
      d = `M${a.x + W / 2} ${a.y} C${a.x + W / 2} ${b.y + H / 2}, ${a.x + W / 2} ${b.y + H / 2}, ${b.x + W} ${b.y + H / 2}`;
    } else if (edge.type === "fail" && b.x > a.x) {
      d = `M${a.x + W * 0.8} ${a.y + H} C${a.x + W * 0.8} ${b.y + H / 2}, ${a.x + W * 0.8} ${b.y + H / 2}, ${b.x} ${b.y + H / 2}`;
      label = { x: a.x + W * 0.8 + 6, y: a.y + H + 14 };
    } else {
      const x1 = a.x + W / 2, x2 = b.x + W / 2, y1 = a.y + H, mid = y1 + GY / 2;
      // An arrowhead takes its direction from the last segment, which must not be empty.
      const bend = x1 === x2 ? "" : `C${x1} ${mid + 8}, ${x2} ${mid - 8}, ${x2} ${y1 + GY}`;
      d = `M${x1} ${y1} ${bend}${b.y > y1 + GY || !bend ? ` L${x2} ${b.y}` : ""}`;
      label = { x: x2 + 6, y: b.y - 6 };
    }
    svg.append(el("path", { d, class: `edge ${edge.type}`, "marker-end": "url(#arrow)" }));
    if (edge.label && label) svg.append(el("text", { ...label, class: "edge-label" }, edge.label));
  }
  for (const node of view.graph.nodes) {
    const { x, y } = at.get(node.id);
    const step = view.steps[node.id];
    if (!step) {
      svg.append(el("g", { class: "unreached" }, el("rect", { x, y, width: W, height: H, rx: 8 }),
        el("text", { x: x + 12, y: y + 38 }, `stop: ${node.kind.replace("_", " ")}`)));
      continue;
    }
    const status = step.status === "not reached" ? "unreached" : step.status;
    const times = step.executions > 1 ? `, ${step.executions} times` : "";
    const elapsed = step.startedAt === null ? null : `${seconds(Date.now() - step.startedAt)} so far`;
    const each = step.executions > 1 ? "avg " : "";
    const numbers = step.executions ? `${each}${step.metrics.durationMs.text} · ${step.metrics.costUsd.text}` : "";
    svg.append(el("g", { class: status, "data-step": node.id },
      el("title", {}, `${node.id} (${node.kind})`),
      el("rect", { x, y, width: W, height: H, rx: 8 }),
      el("text", { x: x + 12, y: y + 20, class: "id" }, node.id),
      el("text", { x: x + 12, y: y + 39 }, `${step.status}${times}`),
      el("text", { x: x + 12, y: y + 56 }, elapsed ?? numbers)));
  }
  return svg;
}

function runPage(view) {
  const { run, totals } = view;
  const now = view.current ? `, now at ${view.current}` : "";
  return [
    el("h2", {}, `${run.ticket} · ${run.workflow}`),
    el("p", {}, el("code", {}, run.runId), " · ", state(run.state), now, run.reason && !view.diagnosis ? ` · ${run.reason}` : "",
      " · definitions ", el("code", {}, short(run.definitions))),
    // A stopped run says what happened and a possible fix; the reason it recorded comes after, smaller.
    ...(view.diagnosis ? [diagnosisBlock(view.diagnosis), run.reason ? el("p", { class: "muted raw-reason" }, `Recorded reason: ${run.reason}`) : null] : []),
    el("p", { class: "muted" }, run.finishedAt === null ? "The run's totals appear when it ends."
      : `Duration ${totals.durationMs.text} · cost ${totals.costUsd.text} · `
        + `tokens ${totals.inputTokens.text} in, ${totals.outputTokens.text} out · fix rounds ${totals.fixRounds.text} · unstable gates ${totals.unstableGates.text} · `
        + `waited at gates ${totals.gateWaitMs.text}`),
    el("div", { class: "scroll" }, graph(view)),
    el("h2", {}, "Steps"),
    el("p", { class: "muted" }, "A step that ran more than once shows the average per execution, as convey stats does."),
    table(["Step", "Last outcome", "Executions", "Duration", "Cost", "Input tokens", "Output tokens", "Gate wait"],
      Object.entries(view.steps).map(([id, s]) => [id, state(s.status), String(s.executions),
        ...["durationMs", "costUsd", "inputTokens", "outputTokens", "gateWaitMs"].map((m) => s.metrics[m].text)])),
    ...gatesSection(view.gates),
  ];
}

/** What each gate reported about single tests. The names come from a report the run wrote, so they are shown as text. */
function gatesSection(gates) {
  const rows = Object.entries(gates ?? {}).flatMap(([id, g]) => [
    ["failing", g.failing], ["unstable", g.unstable], ["failed before, no test report", g.unchecked],
    ["removed", g.removed], ["newly skipped", g.newlySkipped],
  ].filter(([, items]) => items.length).map(([what, items]) => [id, what, items.join(" · ")]));
  if (!rows.length) return [];
  return [el("h2", {}, "Tests"), table(["Gate step", "Kind", "Names"], rows)];
}

async function get(path) {
  const response = await fetch(path);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

let drawn = "";
let shown = "";
// The project the Now page last drew; a draw of another one is a filter change, whoever started it.
let drawnProject = null;
let asked = 0;

// The Now page's project, "" for all; it stays here too, so the filter works where localStorage cannot be used.
const storage = (() => { try { return localStorage; } catch { return null; } })();
let project = savedProject(storage);
function pickProject(p) {
  project = p;
  saveProject(storage, p);
  // Any belt motion is called off, so that the choice applies at once.
  stop();
  refresh("filter");
}

/** Redraws only when what was read has changed, so that a chart under the pointer stays put. */
async function refresh(picked) {
  // While boxes move, the page they move over stays; the next read draws what came in meanwhile.
  const same = (location.hash || "#/now") === shown;
  // A filter changing is not tickets moving: it plays nothing and applies at once.
  if (busy() && same && picked !== "filter") return;
  if (!same) stop();
  const mine = ++asked;
  // The list of runs was the first page once; a bookmark of it opens the Event Log.
  if (location.hash === "#/runs") history.replaceState(null, "", "#/events");
  // The Metrics page was called Measures once; an old link to it opens Metrics.
  if (location.hash === "#/measures") history.replaceState(null, "", "#/metrics");
  const hash = location.hash || "#/now";
  const run = /^#\/runs\/(.+)$/.exec(hash)?.[1];
  const plans = hash === "#/plans" || hash.startsWith("#/plans/");
  const active = planInHash(hash);
  const workflow = /^#\/workflows\/(.+)$/.exec(hash)?.[1];
  const page = hash === "#/metrics" ? "metrics" : plans ? "plans" : hash === "#/workflows" || workflow ? "workflows" : hash === "#/events" ? "events" : run ? "run" : "now";
  for (const name of ["now", "plans", "workflows", "metrics", "events"]) {
    document.getElementById(`nav-${name}`).toggleAttribute("aria-current", page === name);
  }
  showHealth();
  try {
    const path = { metrics: () => metricsQuery(), run: () => `/api/runs/${encodeURIComponent(run)}`, events: () => "/api/runs", now: () => "/api/now", plans: () => "/api/now", workflows: () => "/api/workflows" };
    const data = await get(path[page]());
    if (mine !== asked) return;
    if (page === "now" || page === "plans") showPlans(data.tickets);
    problem.hidden = true;
    const elapsing = page === "run" && data.current ? Math.floor(Date.now() / 1000) : 0;
    // The Now and Plans pages say how long each ticket has waited, to the minute.
    // The Event Log draws unfinished runs to this minute; their spans' open end grows with every read and is left out.
    const unfinished = page === "events" && data.some((r) => r.finishedAt === null);
    const minute = page === "now" || page === "plans" || unfinished ? Math.floor(Date.now() / 60_000) : 0;
    const compared = page === "events" ? data.map((r) => (r.finishedAt === null ? { ...r, spans: r.spans.map((g, i, all) => (i === all.length - 1 ? { ...g, to: null } : g)) } : r)) : data;
    const next = JSON.stringify([hash, compared, elapsing, minute, page === "now" ? project : ""]);
    const shownNow = page === "now" ? { tickets: shownTickets(data.tickets, project), lastMerged: data.lastMerged } : null;
    // A redraw would close a list being chosen from; the Now page's project list still takes the timed updates.
    if (next === drawn || (!picked && document.activeElement?.tagName === "SELECT" && document.activeElement.id !== "now-project")) return;
    // On the Now page the boxes move first, and the cards follow once it is redrawn.
    const filter = picked === "filter" || (page === "now" && shown === hash && drawnProject !== project);
    const moving = page === "now" && shown === hash && !filter;
    if (moving) {
      await advance(shownNow);
      if (mine !== asked) return;
    }
    const cards = moving ? cardPlaces(main) : null;
    drawn = next;
    const focused = document.activeElement?.id;
    // A new table starts at its left edge, so the same page's tables go back to the column being read.
    const lefts = shown === hash ? [...main.querySelectorAll(".scroll")].map((s) => s.scrollLeft) : [];
    // A page arriving or a filter changing plays its entry; a redraw of the same page does not.
    const arrived = shown !== hash;
    const arriving = arrived || (Boolean(picked) && !filter);
    // A redraw keeps the reader's place; the first draw after a reload goes back to where they were.
    const before = scrollY;
    const first = shown === "";
    shown = hash;
    drawnProject = page === "now" ? project : null;
    main.replaceChildren(...page === "metrics" ? metricsPage(data, () => refresh(true)) : { now: (d) => nowPage(d, { project, onPick: pickProject }), plans: (d) => plansPage(d, active), workflows: (d) => workflowsPage(d, workflow && decodeURIComponent(workflow)), events: eventsPage, run: runPage }[page](data));
    if (page === "events") placeDays(main);
    enter(arriving);
    scrollTo(scrollX, place({ arrived, picked: Boolean(picked) && !filter, first, before, saved: first ? recalled(sessionStorage, hash) : null }));
    // Only on arriving, so that the poll does not keep scrolling.
    if (arrived && active) main.querySelector(".token.active")?.scrollIntoView({ block: "center" });
    main.querySelectorAll(".scroll").forEach((s, i) => { if (lefts[i]) s.scrollLeft = lefts[i]; });
    if (page === "now") mount(main.querySelector(".line"), shownNow.tickets, { quiet: filter });
    if (cards) glide(main, cards);
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  } catch (error) {
    if (mine !== asked) return;
    problem.textContent = `Could not read: ${error.message}`;
    problem.hidden = false;
  }
}

/** Shows the Plans tab, with its count, only while a plan waits; after an approval the hashchange to Now reads again and hides it. */
const plansLink = document.getElementById("nav-plans");
function showPlans(tickets) {
  const tab = plansTab(tickets);
  plansLink.hidden = tab.hidden;
  // The count is a badge; the tab's words stay "Plans" when nothing waits.
  const waiting = /\((\d+)\)/.exec(tab.text)?.[1];
  plansLink.replaceChildren("Plans", ...(waiting ? [Object.assign(document.createElement("span"), { className: "count", textContent: waiting })] : []));
}

const healthLine = document.getElementById("health");
// On a phone the line goes under the page, unless something fails.
const phone = matchMedia("(max-width: 720px)");
let service = { line: "", failing: [] };
function showHealth() {
  // The Now page counts tickets itself, so its line leaves out the count of runs.
  const onNow = !["#/metrics", "#/events", "#/plans", "#/workflows"].includes(location.hash) && !/^#\/(runs|plans\/|workflows\/)/.test(location.hash);
  healthLine.textContent = onNow ? service.line.replace(/^\d+ queued, \d+ running, \d+ waiting(; )?/, "") : service.line;
  const failing = service.failing.length > 0;
  healthLine.classList.toggle("bad", failing);
  const below = phone.matches && !failing;
  if (below && main.nextElementSibling !== healthLine) main.after(healthLine);
  else if (!below && healthLine.parentElement !== document.querySelector("header")) document.querySelector("header").append(healthLine);
}
async function health() {
  try {
    service = await get("/api/health");
  } catch {
    service = { line: "health unknown", failing: [] };
  }
  showHealth();
  // The Plans tab appears and goes on every page; a failed read leaves it as it was.
  try {
    showPlans((await get("/api/now")).tickets);
  } catch {}
}
phone.addEventListener("change", showHealth);
setInterval(health, 5000);
health();

// The page puts the place back itself, after it has drawn.
history.scrollRestoration = "manual";
// Not before the first draw: the empty page that is loading would save the top.
addEventListener("scroll", () => { if (shown !== "") remember(sessionStorage, location.hash || "#/now", scrollY); }, { passive: true });
addEventListener("hashchange", () => refresh());
// The metrics read the whole journal, the workflows the factory's files, and the Event Log every run; they are asked for less often.
let ticks = 0;
setInterval(() => {
  if (!["#/metrics", "#/workflows", "#/events"].includes(location.hash) && !location.hash.startsWith("#/workflows/") || ++ticks % 5 === 0) refresh();
}, 1000);
refresh();
