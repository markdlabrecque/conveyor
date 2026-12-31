// The Event Log: a row of days, and the chosen day's runs as bars on a timeline, one lane per ticket under its project.
// Days and times are the browser's own. Text reaches the page through textContent alone, and sizes through style.setProperty,
// since the page's content security policy ignores style attributes. The functions before the drawing use no DOM, so the tests import them.
import { diagnosisBlock } from "./diagnosis.js";

const HOUR = 3_600_000;
const pad = (n) => String(n).padStart(2, "0");
/** The local day a time falls on, as 2026-12-26. */
export const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
/** The local midnight that ends a time's day; a day may last 23 or 25 hours. */
export const localMidnightAfter = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); };
const hourOf = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime(); };
/** Days with runs, oldest first, each with its runs in the order they started. */
export const groupDays = (runs) => [...Map.groupBy(runs.toSorted((a, b) => a.createdAt - b.createdAt), (r) => dayKey(r.createdAt))]
  .map(([key, rs]) => ({ key, at: rs[0].createdAt, runs: rs }));
/** Where a run's bar ends on its day's timeline: at its end, or at midnight with `past` when it went on. */
export const cutAtMidnight = (run, now) => {
  const end = run.finishedAt ?? now, midnight = localMidnightAfter(run.createdAt);
  return { end: Math.min(end, midnight), past: end > midnight };
};
/** The ticks of a timeline from `from` to `to`, no more than about `room` of them. */
export const axis = (from, to, room) => {
  const step = ([0.25, 0.5, 1, 2, 3, 4, 6, 12].find((s) => (to - from) / (s * HOUR) <= room) ?? 24) * HOUR;
  const ticks = [];
  for (let t = from; t <= to - (to - from) * 0.02; t += step) ticks.push(t);
  return ticks;
};
export const took = (ms) => {
  const s = Math.round(ms / 1000), m = Math.round(s / 60);
  return s < 60 ? `${s}s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${pad(m % 60)}`;
};
export const money = (n) => (n === null || n === undefined ? null : `$${n.toFixed(2)}`);
/** A reason's paragraph and list items, each split into plain text, `code` and **bold**. */
export const reason = (text) => text.split(/ - (?=\*\*|[A-Z`])/).map((part, i) => ({
  tag: i ? "li" : "p",
  parts: part.split(/(`[^`]+`|\*\*[^*]+\*\*)/).filter(Boolean).map((t) =>
    t.length > 2 && t.startsWith("`") ? { tag: "code", text: t.slice(1, -1) } : t.length > 4 && t.startsWith("**") ? { tag: "b", text: t.slice(2, -2) } : { tag: null, text: t }),
}));
export const LIVE = ["queued", "running", "waiting", "parked"];
const stopped = (r) => r.state === "failed" || r.state === "needs_person";
/** The words a day's heading counts runs in: each live state by its own name, then stopped, cancelled and delivered. */
export const GROUPS = [...LIVE.map((s) => [s, (r) => r.state === s]), ["stopped", stopped], ["cancelled", (r) => r.state === "cancelled"], ["delivered", (r) => r.state === "delivered"]];
const PILE = [["ev-s-live", (r) => LIVE.includes(r.state)], ["ev-s-bad", stopped], ["ev-s-off", (r) => r.state === "cancelled"], ["ev-s-ok", (r) => r.state === "delivered"]];
/** A name made safe for an element's id. */
const safe = (text) => text.replace(/[^A-Za-z0-9-]/g, (c) => `.${c.codePointAt(0).toString(16)}.`);
const ticketOf = (r) => `${r.project} ${r.ticket}`;
const lengthOf = (r, now) => (r.finishedAt ?? now) - r.createdAt;
const waitOf = (rs) => rs.flatMap((r) => r.spans).filter((g) => g.kind === "wait").reduce((n, g) => n + g.to - g.from, 0);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const short = (commit) => (commit === null || commit === "unpinned" ? "unpinned" : commit.slice(0, commit.startsWith("folder-") ? 19 : 12));
const format = (options) => (ms) => new Intl.DateTimeFormat(undefined, options).format(ms);
const time = format({ hour: "2-digit", minute: "2-digit" }), exact = format({ day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dayName = format({ weekday: "long", day: "numeric", month: "long" }), weekday = format({ weekday: "short" }), dayShort = format({ day: "numeric", month: "short" });

/** The reader's choices, kept through the page's redraws. */
const chosen = { day: null, project: "", open: null, left: null, picked: false };

function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (typeof value === "function") node.addEventListener(name.slice(2), value);
    else if (value !== null && value !== undefined) node.setAttribute(name, value);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
const place = (node, sizes) => { for (const [name, value] of Object.entries(sizes)) node.style.setProperty(name, value); return node; };
const stateWord = (s) => h("span", { class: s }, s.replace("_", " "));

/** Puts the row of days back where the reader left it; at first it shows the newest day. */
export function placeDays(main) {
  const row = main.querySelector(".ev-days");
  if (row) row.scrollLeft = chosen.left ?? row.scrollWidth;
}

export function eventsPage(runs) {
  if (!runs.length) return [h("h2", {}, "Event Log"), h("p", {}, "No runs yet. Start one with convey run.")];
  const now = Date.now(), today = dayKey(now), yesterday = dayKey(localMidnightAfter(now) - 36 * HOUR);
  const days = groupDays(runs);
  const projects = [...new Set(runs.map((r) => r.project))].sort();
  if (!chosen.picked || !days.some((d) => d.key === chosen.day)) Object.assign(chosen, { day: days.at(-1).key, open: chosen.day === days.at(-1).key ? chosen.open : null });
  if (chosen.project && !projects.includes(chosen.project)) Object.assign(chosen, { project: "", open: null });
  const most = Math.max(...days.map((d) => d.runs.length));
  const strip = h("div", { class: "ev-days", role: "group", "aria-label": "Day", onscroll: () => { if (chosen.picked) chosen.left = strip.scrollLeft; } });
  const title = h("div"), body = h("div");

  function drawDays() {
    strip.replaceChildren(...days.map((d) => h("button", {
      type: "button", class: "ev-d", id: `ev-day-${d.key}`, "aria-pressed": String(d.key === chosen.day), "aria-label": `${dayName(d.at)}, ${plural(d.runs.length, "run")}`,
      onclick: () => { Object.assign(chosen, { day: d.key, open: null, picked: true }); drawDays(); draw(); },
    }, h("em", {}, String(d.runs.length)),
    h("span", { class: "ev-pile" }, PILE.map(([c, f]) => [c, d.runs.filter(f).length]).filter(([, n]) => n)
      .map(([c, n]) => place(h("i", { class: c }), { height: `${Math.max(3, (n / most) * 72)}px` }))),
    h("b", {}, d.key === today ? "Today" : weekday(d.at)), h("span", {}, dayShort(d.at)))));
  }

  function draw() {
    const day = days.find((d) => d.key === chosen.day);
    const shown = day.runs.filter((r) => !chosen.project || r.project === chosen.project);
    if (!shown.some((r) => ticketOf(r) === chosen.open)) chosen.open = null;
    const words = GROUPS.map(([w, f]) => [shown.filter(f).length, w]).filter(([n]) => n).map(([n, w]) => `${n} ${w}`).join(", ");
    const waited = waitOf(shown);
    title.replaceChildren(h("h3", {}, day.key === today ? "Today" : day.key === yesterday ? "Yesterday" : dayName(day.at)),
      h("p", {}, shown.length ? `${plural(shown.length, "run")} started: ${words}.${waited ? ` ${took(waited)} spent waiting for a person, added over all runs.` : ""}`
        : "No runs of this project started that day."));
    if (!shown.length) return body.replaceChildren();
    const cuts = new Map(shown.map((r) => [r, cutAtMidnight(r, now)]));
    const from = hourOf(shown[0].createdAt), last = Math.max(...[...cuts.values()].map((c) => c.end));
    const to = Math.min(localMidnightAfter(from), Math.max(last + (last - from) * 0.02, from + HOUR));
    const x = (ms) => ((ms - from) / (to - from)) * 100;
    const lanes = [...Map.groupBy([...Map.groupBy(shown, ticketOf)].map(([key, rs]) => ({ key, rs })), (t) => t.rs[0].project)];
    body.replaceChildren(...[
      h("div", { class: "ev-axis", "aria-hidden": "true" }, h("div", {}, axis(from, to, globalThis.innerWidth < 760 ? 5 : 9).map((t) => place(h("span", {}, time(t)), { left: `${x(t)}%` })))),
      lanes.map(([project, tickets]) => [h("p", { class: "ev-pj" }, project), tickets.map(({ key, rs }) => {
        const first = rs[0], open = chosen.open === key, id = `ev-lane-${safe(first.project)}_${safe(first.ticket)}`;
        return [h("button", {
          type: "button", class: "ev-lane", id, "aria-expanded": String(open),
          onclick: () => { chosen.open = open ? null : key; draw(); document.getElementById(id)?.focus({ preventScroll: true }); },
        }, h("span", { class: "ev-who" }, h("b", {}, first.ticket), first.title ? h("span", {}, first.title) : null),
        h("span", { class: "ev-rail", role: "img", "aria-label": rs.map((r) => `${time(r.createdAt)} ${r.workflow}, ${r.state.replace("_", " ")}, ${took(lengthOf(r, now))}`).join("; ") },
          rs.map((r) => {
            const { end, past } = cuts.get(r), wide = Math.max(1, end - r.createdAt);
            const bar = h("span", { class: `ev-run ev-is-${r.state}${past ? " ev-past" : ""}`, title: past ? `Went on until ${exact(r.finishedAt ?? now)}` : null },
              r.spans.filter((g) => g.from < end).map((g, i, all) => {
                const stop = r.finishedAt === null && i === all.length - 1 ? end : Math.min(end, g.to);
                return place(h("i", { class: `ev-g-${g.kind}` }), { left: `${((g.from - r.createdAt) / wide) * 100}%`, width: `${((stop - g.from) / wide) * 100}%` });
              }));
            return place(bar, { left: `${x(r.createdAt)}%`, width: `max(5px, ${x(end) - x(r.createdAt)}%)` });
          })),
        h("span", { class: "ev-len" }, took(rs.reduce((n, r) => n + lengthOf(r, now), 0)))),
        open ? h("div", { class: "ev-more" }, rs.toReversed().map((r) => opened(r, now))) : null];
      })])].flat(Infinity).filter(Boolean));
  }

  const select = h("select", { id: "ev-project", "aria-label": "Project", onchange: () => { Object.assign(chosen, { project: select.value, open: null }); draw(); } },
    h("option", { value: "" }, "All projects"), projects.map((p) => h("option", { value: p }, p)));
  select.value = chosen.project;
  const legend = h("p", { class: "ev-lg" },
    [["ev-g-work", "Working"], ["ev-g-wait", "Waiting for a person"], ["ev-g-idle", "Queued, paused, or stopped before a retry"]].map(([c, t]) => h("span", {}, h("i", { class: c }), t)),
    [["ev-s-ok", "Delivered"], ["ev-s-bad", "Stopped"], ["ev-s-off", "Cancelled"]].map(([c, t]) => h("span", {}, h("i", { class: `${c} ev-dot` }), t)),
    h("span", {}, h("b", { class: "ev-on" }), "Goes on past midnight"));
  drawDays();
  draw();
  return [h("h2", {}, "Event Log"), strip, h("section", { class: "ev-tape" }, h("div", { class: "ev-top" }, title, select), legend, body)];
}

/** One run of the opened ticket: what it did, why it stopped, and everything the old table said. */
function opened(r, now) {
  const waited = waitOf([r]);
  const facts = [["Run", h("a", { href: `#/runs/${r.runId}`, class: "mono" }, r.runId)], ["Now at", r.current ?? "-"], ["Started", exact(r.createdAt)],
    ["Finished", r.finishedAt === null ? "-" : exact(r.finishedAt)], ["Cost", money(r.costUsd) ?? "-"], ["Definitions", h("code", {}, short(r.definitions))]];
  return h("div", {},
    h("h4", {}, r.workflow, stateWord(r.state), h("small", {}, `${time(r.createdAt)}, ${r.finishedAt === null ? "running for" : "took"} ${took(lengthOf(r, now))}${waited ? `, ${took(waited)} of it waiting for a person` : ""}`)),
    r.diagnosis ? h("div", { class: "ev-why" }, diagnosisBlock(r.diagnosis))
      : r.reason && r.state !== "delivered" ? h("div", { class: "ev-why" }, reason(r.reason).map((line) => h(line.tag, {}, line.parts.map((p) => (p.tag ? h(p.tag, {}, p.text) : p.text))))) : null,
    h("dl", { class: "ev-facts" }, facts.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v)))));
}
