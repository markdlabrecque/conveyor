// The Metrics page: four questions, each with its own chart. The averages and
// the text of every metric are the server's, counted as `convey stats` counts
// them; the charts draw each run's own figures. Text reaches the page through
// textContent alone.
import { newestRuns, outcome, resultRows } from "./clutter.js";
import { contents, JUMP_HREF } from "./contents.js";

const mins = (ms) => {
  const m = ms / 60_000;
  if (m >= 60) return `${Math.floor(Math.round(m) / 60)} h ${Math.round(m) % 60} min`;
  return m >= 10 || m === 0 ? `${Math.round(m)} min` : `${m.toFixed(1)} min`;
};
const usd = (v) => `$${v.toFixed(2)}`;
const tokens = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${Math.round(v / 1e3)}k` : String(Math.round(v)));

// name, explainer, how it is counted, the name it had, and how it is written
// when that is not `convey stats`' own text.
const METRICS = {
  deliveryRate: ["Delivered", "Finished with a merge request for you to look at.",
    "Delivered runs, out of runs that were delivered, failed or stopped for a person. Cancelled runs are left out.", "Delivery rate"],
  mergedRate: ["Merged", "Merge requests that were accepted.",
    "Merged, out of merge requests that were merged or closed. Ones still open do not count.", "Merged rate"],
  peopleCommitRate: ["Edited by a person", "A person added their own commits before it was decided.",
    "Out of merge requests that were merged or closed.", "Changed by people"],
  revisions: ["Follow-up changes", "Times Conveyor changed a merge request after opening it.",
    "Average per merge request that was merged or closed. Catching up with the target branch is not counted.", "Revisions per change request"],
  durationMs: ["Start to finish", "From picking up the ticket to the end of the run.",
    "Average per finished run. It includes waiting for you and pauses between retries.", "Duration", mins],
  gateWaitMs: ["Waiting for you", "A plan or a question waited for your answer.",
    "Average per finished run, from asking to your answer.", "Wait at human gates", mins],
  verifyFirstTryRate: ["Passed first time", "Tests and rules passed with no repair.",
    "Counts the first run of each check. A rule such as a protected file counts as a miss, as a failing test does.", "Verify pass rate, first try"],
  fixRounds: ["Repair rounds", "Times an agent went back to fix its own work.",
    "Average per finished run, after a failed check, ticket check or review.", "Fix rounds per run"],
  ruleBlocks: ["Stopped by a rule", "A fixed rule refused the change.",
    "Average per finished run. Rules cover protected files, change size and large files, among others.", "Rule blocks per run"],
  reviewBlockRate: ["Sent back by review", "The reviewing agent found a problem that had to be fixed.",
    "Out of all reviews. The reviewer is an agent, not a person.", "Review block rate"],
  unstableGates: ["Flaky tests", "A test failed, then passed on the same code.",
    "Average per finished run. Flaky tests cost no repair round.", "Unstable gates per run"],
  costUsd: ["Cost", "What the agents' work would cost at list price.",
    "Average per finished run. Work on a subscription is not billed this way.", "Cost", usd],
  inputTokens: ["Text read", "Tokens the agents read. A token is about four letters.",
    "Average per finished run, including text read again from the cache.", "Input tokens", tokens],
  outputTokens: ["Text written", "Tokens the agents wrote, code included.", "Average per finished run.", "Output tokens", tokens],
};
const STEP_COLUMNS = { durationMs: "Duration", costUsd: "Cost", inputTokens: "Text read", outputTokens: "Text written", gateWaitMs: "Waiting for you" };

const OUTCOMES = {
  merged: ["Merged", "c-ok", "✓"], open: ["Delivered, not decided", "c-live", "◷"], closed: ["Closed unmerged", "c-off", "×"],
  needs_person: ["Stopped, needs you", "c-wait", "!"], failed: ["Failed", "c-bad", "✕"], cancelled: ["Cancelled", "c-off", "–"],
  running: ["Running now", "c-live", "▸"], waiting: ["Waiting for you", "c-wait", "◷"], parked: ["Paused on a usage limit", "c-wait", "‖"],
  queued: ["Queued", "c-off", "…"],
};
/** The one row that holds several outcomes. */
const DELIVERED = ["Delivered", "c-ok", "✓"];

/** What the reader chose. It outlives a redraw. */
const PROJECT_KEY = "conveyor-metrics-project";
const chosen = { project: null, kind: "new", older: null, newer: null };
const open = new Set();
const all = new Set();
/** Outcomes whose tickets the reader opened or closed, against how they start. */
const turned = new Set();

export function metricsQuery() {
  if (chosen.project === null) {
    try {
      chosen.project = localStorage.getItem(PROJECT_KEY);
    } catch {}
  }
  // An empty project means All projects, so it goes out; other empty values do not.
  return `/api/metrics?${new URLSearchParams(Object.entries(chosen).filter(([k, v]) => v || (k === "project" && v !== null && v !== undefined)))}`;
}

function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.flat().filter((c) => c !== null));
  return node;
}
/** A part of a chart: its size is set as a property, which the page's content policy allows. */
function sized(tag, attributes, style, ...children) {
  const node = h(tag, attributes, ...children);
  Object.assign(node.style, style);
  return node;
}

const tips = new WeakMap();
/** Gives an element a tooltip. One that is not a control is named by it, so that it reads without one. */
function tipped(node, title, body) {
  tips.set(node, [title, body]);
  node.setAttribute("data-tip", "");
  if (node.tagName !== "BUTTON") {
    node.setAttribute("tabindex", "-1");
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", `${title}. ${body}`);
  }
  return node;
}

const tip = h("div", { id: "tip", role: "tooltip" });
tip.hidden = true;
document.body.append(tip);
const hide = () => (tip.hidden = true);
function show(node) {
  const [title, body] = tips.get(node);
  tip.replaceChildren(h("b", {}, title), body);
  tip.hidden = false;
  tip.style.left = tip.style.top = "0";
  const at = node.getBoundingClientRect(), width = tip.offsetWidth, height = tip.offsetHeight;
  const left = Math.max(8, Math.min(document.documentElement.clientWidth - width - 8, at.left + at.width / 2 - width / 2));
  tip.style.left = `${left + scrollX}px`;
  tip.style.top = `${(at.top - height - 8 < 0 ? at.bottom + 8 : at.top - height - 8) + scrollY}px`;
}
const tipUnder = (event) => {
  const node = event.target.closest?.("[data-tip]");
  if (node && tips.has(node)) show(node);
  else hide();
};
// A tap raises both; the click also covers a control already under the pointer.
document.addEventListener("pointerover", tipUnder);
document.addEventListener("click", tipUnder);
document.addEventListener("focusin", (event) => (event.target.matches(":focus-visible") ? tipUnder(event) : null));
document.addEventListener("focusout", hide);
document.addEventListener("keydown", (event) => (event.key === "Escape" ? hide() : null));
addEventListener("hashchange", hide);

/** One stop for Tab in a chart; the arrow keys move between its marks. */
function roving(chart, which = "[data-tip]") {
  const marks = [...chart.querySelectorAll(which)];
  marks[0]?.setAttribute("tabindex", "0");
  chart.addEventListener("keydown", (event) => {
    const at = marks.indexOf(document.activeElement);
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (at < 0 || !step) return;
    event.preventDefault();
    const next = marks[(at + step + marks.length) % marks.length];
    marks[at].setAttribute("tabindex", "-1");
    next.setAttribute("tabindex", "0");
    next.focus();
  });
  return chart;
}

export function metricsPage(data, reload) {
  hide();
  if (!data.total) return [h("p", {}, "No runs yet. Start one with convey run.")];

  const version = (id) => data.versions.find((v) => v.id === (id ?? "unpinned"));
  const date = (at) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const nameOf = (id) => `Version ${version(id).number}`;
  const written = (name, cell) => (cell.value === null || !METRICS[name][4] ? cell.text : METRICS[name][4](cell.value));
  const about = (run) => `Ticket ${run.ticket}, ${run.project}. ${OUTCOMES[outcome(run)][0]}. Started ${date(run.createdAt)} on ${nameOf(run.definitions).toLowerCase()}. `
    + `${run.durationMs === null ? "Not finished yet" : `${mins(run.durationMs)} in all`}, ${mins(run.gateWaitMs)} waiting for you, ${usd(run.costUsd)}.`;

  const choose = (change) => {
    if ("project" in change) {
      try {
        localStorage.setItem(PROJECT_KEY, change.project);
      } catch {}
    }
    Object.assign(chosen, change);
    reload();
  };
  const segment = (label, key, options) => h("span", { class: "seg", role: "group", "aria-label": label },
    h("span", { class: "muted" }, label),
    options.map(([value, text]) => {
      const button = h("button", { type: "button", id: `${key}-${value || "all"}`, "aria-pressed": String(chosen[key] === value) }, text);
      button.addEventListener("click", () => choose({ [key]: value }));
      return button;
    }));
  if (data.project === null) {
    const pick = (value, text) => {
      const button = h("button", { type: "button", id: `project-${value || "all"}` }, text);
      button.addEventListener("click", () => choose({ project: value }));
      return button;
    };
    return [
      h("h2", {}, "Choose a project"),
      h("div", { class: "picker" }, data.projects.map((p) => pick(p, p))),
      h("div", { class: "picker-all" }, pick("", "All projects")),
    ];
  }
  /** What the page drew, in order, for its table of contents. Each part records itself, so a new one gets its link with no second edit. */
  const marks = [];
  const fold = (id, title, ...children) => {
    const toc = children[0]?.toc === true;
    if (toc) {
      children.shift();
      marks.push({ id, title, level: 1 });
    }
    const node = h("details", toc ? { id, tabindex: "-1", "data-jump": "" } : { id }, h("summary", { id: `${id}-summary` }, title), children);
    node.open = open.has(id);
    node.addEventListener("toggle", () => (node.open ? open.add(id) : open.delete(id)));
    return node;
  };
  const table = (head, rows) => h("div", { class: "scroll" }, h("table", {},
    h("thead", {}, h("tr", {}, head.map((c) => h("th", {}, c)))),
    h("tbody", {}, rows.map((row) => h("tr", {}, row.map((c) => h("td", {}, c)))))));
  /** The newest of a long chart, until the reader asks for all of it. It redraws in place, so the reader is not sent to the top. */
  const newest = (id, runs, draw) => {
    const chart = h("div", {});
    const button = h("button", { type: "button", class: "more", id: `more-${id}` });
    const redraw = () => {
      const { shown, button: text } = newestRuns(runs, all.has(id));
      button.textContent = text ?? "";
      button.hidden = text === null;
      chart.replaceChildren(draw(shown));
    };
    button.addEventListener("click", () => {
      if (!all.delete(id)) all.add(id);
      redraw();
    });
    redraw();
    return h("div", {}, chart, button);
  };

  const how = (name) => {
    const [title, , counted, was] = METRICS[name];
    const cell = data.metrics[name];
    return tipped(h("button", { type: "button", class: "how", id: `how-${name}`, "aria-label": `How ${title} is counted` }, "i"),
      `${title}: how it is counted`, `${counted} Also called ${was}. convey stats: ${cell.text}.`);
  };
  const tile = (name) => (marks.push({ id: `m-${name}`, title: METRICS[name][0], level: 2 }), h("div", { class: "tile", id: `m-${name}`, tabindex: "-1", "data-jump": "", "data-metric": name },
    h("h3", {}, METRICS[name][0]), how(name), h("b", {}, written(name, data.metrics[name])), h("p", {}, METRICS[name][1])));
  const question = (key, title, big, line, chart, names) => (marks.push({ id: `q-${key}`, title, level: 1 }), h("section", { class: "q", id: `q-${key}`, tabindex: "-1", "data-jump": "" },
    h("h2", {}, title),
    h("div", { class: "qb" }, h("div", {}, h("div", { class: "big" }, big), h("p", { class: "muted" }, line)), chart),
    h("div", { class: "tiles" }, names.map(tile))));

  const runs = data.runs;
  const ended = runs.filter((r) => r.durationMs !== null);
  const sum = (values) => values.reduce((a, b) => a + b, 0);

  /** One outcome: its count and its share of all runs, and its tickets behind a click. */
  function resultRow({ key, count, parts, open: atFirst }) {
    const [text, colour, icon] = OUTCOMES[key] ?? DELIVERED;
    const name = (part) => h("span", {}, h("b", { class: OUTCOMES[part.outcome][1], "aria-hidden": "true" }, `${OUTCOMES[part.outcome][2]} `), `${OUTCOMES[part.outcome][0]} `, h("span", { class: "muted" }, String(part.runs.length)));
    const tickets = h("div", { class: "tickets", id: `tickets-${key}` }, parts.flatMap((part) => [
      parts.length > 1 ? name(part) : null,
      roving(h("div", { class: "pills" }, part.runs.map((r) => tipped(h("span", { class: `pill ${OUTCOMES[part.outcome][1]}` }, r.ticket), `${r.ticket}: ${OUTCOMES[part.outcome][0]}`, about(r))))),
    ]));
    const button = h("button", { type: "button", class: "turn", id: `turn-${key}`, "aria-controls": tickets.id, "aria-label": `${text}, ${count} run${count === 1 ? "" : "s"}: tickets` },
      h("b", { class: colour, "aria-hidden": "true" }, icon), h("span", {}, text));
    const draw = () => {
      const showing = atFirst !== turned.has(key);
      tickets.hidden = !showing;
      button.setAttribute("aria-expanded", String(showing));
    };
    button.addEventListener("click", () => {
      if (!turned.delete(key)) turned.add(key);
      draw();
    });
    draw();
    return h("div", { class: "outcome" }, button,
      h("div", { class: "parts share" }, parts.map((part) => tipped(sized("i", { class: OUTCOMES[part.outcome][1] }, { width: `${part.share * 100}%` }),
        `${OUTCOMES[part.outcome][0]}: ${part.runs.length}`, `${part.runs.length} of ${runs.length} runs, ${(part.share * 100).toFixed(part.share < 0.1 ? 1 : 0)}%.`))),
      h("span", { class: "n" }, String(count)), tickets);
  }

  function results() {
    const counted = ended.filter((r) => r.state !== "cancelled");
    const chart = roving(h("div", {}, resultRows(runs).map(resultRow)), ".share [data-tip]");
    return question("results", "Do tickets get finished?",
      counted.length ? `${counted.filter((r) => r.state === "delivered").length} of ${counted.length}` : "–",
      "finished runs delivered a merge request. Cancelled runs are left out.",
      chart, ["deliveryRate", "mergedRate", "peopleCommitRate", "revisions"]);
  }

  function time() {
    const chart = newest("time", ended, (shown) => {
      const top = Math.max(...shown.map((r) => r.durationMs), 1);
      return roving(h("div", {}, shown.map((r) => {
        const idle = Math.max(0, r.durationMs - r.workingMs - r.gateWaitMs);
        const part = (kind, ms) => (ms ? sized("i", { class: kind }, { width: `${(ms / top) * 100}%` }) : null);
        return tipped(h("div", { class: "stack" },
          h("span", {}, r.ticket),
          h("span", { class: "parts" }, part("k-work", r.workingMs), part("k-wait", r.gateWaitMs), part("k-idle", idle)),
          h("span", { class: "n" }, mins(r.durationMs))),
        `${r.ticket}: ${mins(r.durationMs)}`, `Working ${mins(r.workingMs)}, waiting for you ${mins(r.gateWaitMs)}, paused or starting up ${mins(idle)}.`);
      })));
    });
    const total = sum(ended.map((r) => r.durationMs));
    const legend = [["k-work", "Conveyor working"], ["k-wait", "Waiting for you"], ["k-idle", "Paused or starting up"]];
    return question("time", "Where does the time go?",
      total ? `${Math.round((sum(ended.map((r) => r.gateWaitMs)) / total) * 100)}%` : "–",
      "of all finished runs' time was spent waiting for your answer.",
      h("div", {}, h("div", { class: "legend" }, legend.map(([kind, text]) => h("span", {}, h("i", { class: kind }), text))), chart),
      ["durationMs", "gateWaitMs"]);
  }

  function repairs() {
    const checked = ended.filter((r) => r.checked);
    const most = Math.max(2, ...checked.map((r) => r.fixRounds));
    const bins = Array.from({ length: most + 1 }, (_, i) => checked.filter((r) => r.fixRounds === i));
    const tallest = Math.max(...bins.map((b) => b.length), 1);
    const rounds = (i) => (i ? `${i} round${i > 1 ? "s" : ""}` : "No repairs");
    const chart = h("div", {},
      roving(h("div", { class: "cols" }, bins.map((b, i) => tipped(
        h("div", { class: "col" }, h("span", {}, String(b.length)), sized("i", {}, { height: `${(b.length / tallest) * 82}%` })),
        `${rounds(i)}: ${b.length} run${b.length === 1 ? "" : "s"}`, b.map((r) => r.ticket).join(", ") || "None.")))),
      h("div", { class: "under" }, bins.map((_, i) => h("span", {}, rounds(i)))));
    return question("repairs", "How much gets redone?",
      checked.length ? `${bins[0].length} of ${checked.length}` : "–",
      "runs that got as far as the checks needed no repairs.",
      chart, ["verifyFirstTryRate", "fixRounds", "ruleBlocks", "reviewBlockRate", "unstableGates"]);
  }

  function cost() {
    const chart = newest("cost", runs, (shown) => {
      const dearest = Math.max(...shown.map((r) => r.costUsd));
      const labelled = shown.find((r) => r.costUsd === dearest);
      return h("div", {},
        roving(h("div", { class: "cols stems" }, shown.map((r) => tipped(
          h("div", { class: `col${r.durationMs === null ? " sofar" : ""}` },
            r === labelled ? h("span", {}, usd(r.costUsd)) : null,
            sized("i", {}, { height: `${dearest ? (r.costUsd / dearest) * 80 : 0}%` })),
          `${usd(r.costUsd)}${r.durationMs === null ? " so far" : ""}`, about(r))))),
        h("div", { class: "ends" }, h("span", {}, `Older: ${date(shown[0].createdAt)}`), h("span", {}, `Newer: ${date(shown.at(-1).createdAt)}`)));
    });
    return question("cost", "What does it cost?", written("costUsd", data.metrics.costUsd), "for an average finished run, at list price.",
      chart, ["costUsd", "inputTokens", "outputTokens"]);
  }

  function comparison() {
    const { older, newer, commits, files } = data.compare;
    const pick = (key, label, side) => {
      const select = h("select", { id: `compare-${key}` }, data.versions.map((v) => h("option", { value: v.id }, `Version ${v.number}, ${date(v.at)}`)));
      select.value = side.id;
      select.addEventListener("change", () => {
        // Both are kept, so that a newer run does not move the other one under the reader.
        select.blur();
        choose({ older: older.id, newer: newer.id, [key]: select.value });
      });
      return h("label", { class: "seg" }, h("span", { class: "muted" }, label), select);
    };
    const has = (side) => `${nameOf(side.id)} has ${side.runs || "no"} run${side.runs === 1 ? "" : "s"} here`;
    const shared = newer.tickets.filter((t) => older.tickets.includes(t));
    const verdict = older.id === newer.id ? ["One version. ", "Both sides are the same, so there is nothing to compare."]
      : !older.runs || !newer.runs ? ["Nothing to compare. ", `${has(older)}; ${has(newer)}.`]
        : shared.length ? ["Read with care. ", `${has(older)}; ${has(newer)}. Both ran ${shared.join(", ")}.`]
          : ["Not a fair comparison. ", `${has(older)}; ${has(newer)}. They share no ticket, so a gap may come from the tickets.`];
    const subject = version(newer.id).subject;
    /** Versions far apart have a long history between them, so only its newest lines are open. */
    const listed = (commits) => {
      const list = (lines) => h("ul", {}, lines.map((c) => h("li", {}, c)));
      return commits.length > 8 ? [list(commits.slice(0, 8)), fold("older-changes", `${commits.length - 8} older changes`, list(commits.slice(8)))] : list(commits);
    };
    const changed = older.id === newer.id ? null : h("div", {},
      h("h3", {}, "What changed"),
      commits?.length ? listed(commits) : h("p", {}, subject ? `${nameOf(newer.id)}: ${subject}` : "No description is recorded for these versions."),
      files === null ? null : !files.length
        ? h("p", { class: "muted" }, "Nothing in factory/ differs: workflows, agent instructions and project settings are the same.")
        : files.length > 6
          ? fold("changed-files", `${files.length} files changed in factory/`, h("ul", {}, files.map((f) => h("li", {}, f.replace(/^factory\//, "")))))
          : h("p", { class: "muted" }, `Files changed in factory/: ${files.map((f) => f.replace(/^factory\//, "")).join(", ")}.`));
    const rows = Object.entries(METRICS).map(([name, [title, explainer, counted, was]]) => {
      const [a, b] = [older.metrics[name], newer.metrics[name]];
      const top = name.endsWith("Rate") ? 1 : Math.max(a.value ?? 0, b.value ?? 0) || 1;
      const at = (value) => `${(value / top) * 100}%`;
      const both = a.value !== null && b.value !== null;
      return h("div", { class: "versus", "data-compare": name },
        h("div", {}, h("h3", {}, title), h("p", {}, explainer)),
        tipped(h("div", { class: "plot" },
          both ? sized("u", {}, { left: at(Math.min(a.value, b.value)), width: at(Math.abs(a.value - b.value)) }) : null,
          a.value === null ? null : sized("i", { class: "old" }, { left: at(a.value) }),
          b.value === null ? null : sized("i", {}, { left: at(b.value) })),
        title, `${nameOf(older.id)}: ${written(name, a)}. ${nameOf(newer.id)}: ${written(name, b)}. ${counted} Also called ${was}.`),
        h("div", { class: "n" }, `${written(name, a)} → ${written(name, b)}`));
    });
    return fold("compare", "Compare two versions", { toc: true },
      h("p", { class: "muted" }, "A version is one commit of Conveyor that runs took their workflows, agent instructions and project settings from."),
      h("div", { class: "filters versions" }, pick("older", "Compare", older), pick("newer", "with", newer)),
      h("div", { class: "note" }, h("b", {}, verdict[0]), verdict[1]),
      changed,
      h("div", { class: "legend" },
        h("span", {}, h("i", { class: "round k-idle" }), nameOf(older.id)),
        h("span", {}, h("i", { class: "round k-work" }), nameOf(newer.id)),
        h("span", {}, "Each row has its own scale")),
      roving(h("div", {}, rows)));
  }

  const projects = [["", "All projects"], ...data.projects.map((p) => [p, p])];
  const rest = [
    ...(runs.length ? [results(), time(), repairs(), cost()] : [h("p", { class: "muted" }, "No runs match these filters.")]),
    comparison(),
    fold("every-run", "Every run as a table", { toc: true }, table(["Ticket", "Project", "Version", "Result", "Start to finish", "Waiting for you", "Cost", "Repair rounds", "Started"],
      [...runs].reverse().map((r) => [h("a", { href: `#/runs/${r.runId}` }, r.ticket), r.project, String(version(r.definitions).number), OUTCOMES[outcome(r)][0],
        r.durationMs === null ? "–" : mins(r.durationMs), mins(r.gateWaitMs), usd(r.costUsd), String(r.fixRounds), date(r.createdAt)]))),
    fold("per-step", "Per step, average per execution", { toc: true }, table(["Workflow", "Step", ...Object.values(STEP_COLUMNS)],
      data.steps.map((s) => [s.workflow, s.step, ...Object.keys(STEP_COLUMNS).map((m) => s.metrics[m].text)]))),
  ];
  const filters = h("div", { class: "filters" },
    segment("Project", "project", projects),
    segment("Work", "kind", [["new", "New tickets"], ["revision", "Follow-up changes"]]),
    h("span", { class: "muted" }, `${runs.length} run${runs.length === 1 ? "" : "s"}`));
  return [tableOfContents(marks), filters, ...rest];
}

/** One link per part the page drew. A jump stays on #/metrics, so the timed redraw keeps it: the place and the focus both hold. */
function tableOfContents(marks) {
  const link = ({ id, title }) => h("a", { href: JUMP_HREF, "data-to": id, id: `toc-${id}` }, title);
  const nav = h("nav", { class: "toc", "aria-label": "On this page" },
    h("span", { class: "muted" }, "On this page"),
    h("ul", {}, contents(marks).map((group) => h("li", {}, link(group),
      group.items.length ? h("ul", {}, group.items.map((item) => h("li", {}, link(item)))) : null))));
  nav.addEventListener("click", (event) => {
    const to = event.target.closest?.("a[data-to]");
    if (!to || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const target = document.getElementById(to.dataset.to);
    if (!target) return;
    // A fold around or at the target opens, and stays open across redraws.
    for (let fold = target.closest("details"); fold; fold = fold.parentElement?.closest("details")) {
      fold.open = true;
      open.add(fold.id);
    }
    // No smooth scrolling, so that a timed redraw cannot catch the page halfway.
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  });
  return nav;
}
