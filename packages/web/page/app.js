// Draws what the server read. Every number shown is the server's text; values
// only set bar lengths. Text reaches the page through textContent alone.
const main = document.getElementById("main");
const problem = document.getElementById("problem");

const TITLES = {
  deliveryRate: "Delivery rate", mergedRate: "Merged rate", peopleCommitRate: "Changed by people", revisions: "Revisions per change request", verifyFirstTryRate: "Verify pass rate, first try", fixRounds: "Fix rounds per run", ruleBlocks: "Rule blocks per run",
  unstableGates: "Unstable gates per run",
  reviewBlockRate: "Review block rate", costUsd: "Cost", inputTokens: "Input tokens", outputTokens: "Output tokens",
  durationMs: "Duration", gateWaitMs: "Wait at human gates",
};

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
const short = (commit) => (commit === null || commit === "unpinned" ? "unpinned" : commit.slice(0, 12));
const seconds = (ms) => `${Math.max(0, Math.round(ms / 1000))}s`;
const plural = (n) => `${n} run${n === 1 ? "" : "s"}`;

function runsPage(runs) {
  if (!runs.length) return [el("p", {}, "No runs yet. Start one with foundry run.")];
  return [el("h2", {}, "Runs"), table(["Run", "Ticket", "Project", "Workflow", "State", "Now at", "Definitions", "Started"],
    runs.map((r) => [
      el("a", { href: `#/runs/${r.runId}` }, r.runId), r.ticket, r.project, r.workflow,
      el("span", {}, state(r.state), r.reason && r.state !== "delivered" ? el("div", { class: "muted" }, r.reason) : null),
      r.current ?? "-", el("code", {}, short(r.definitions)), new Date(r.createdAt).toLocaleString(),
    ]))];
}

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
    const numbers = step.executions ? `${each}${step.measures.durationMs.text} · ${step.measures.costUsd.text}` : "";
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
    el("p", {}, el("code", {}, run.runId), " · ", state(run.state), now, run.reason ? ` · ${run.reason}` : "",
      " · definitions ", el("code", {}, short(run.definitions))),
    el("p", { class: "muted" }, run.finishedAt === null ? "The run's totals appear when it ends."
      : `Duration ${totals.durationMs.text} · cost ${totals.costUsd.text} · `
        + `tokens ${totals.inputTokens.text} in, ${totals.outputTokens.text} out · fix rounds ${totals.fixRounds.text} · unstable gates ${totals.unstableGates.text} · `
        + `waited at gates ${totals.gateWaitMs.text}`),
    el("div", { class: "scroll" }, graph(view)),
    el("h2", {}, "Steps"),
    el("p", { class: "muted" }, "A step that ran more than once shows the average per execution, as foundry stats does."),
    table(["Step", "Last outcome", "Executions", "Duration", "Cost", "Input tokens", "Output tokens", "Gate wait"],
      Object.entries(view.steps).map(([id, s]) => [id, state(s.status), String(s.executions),
        ...["durationMs", "costUsd", "inputTokens", "outputTokens", "gateWaitMs"].map((m) => s.measures[m].text)])),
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

/** One chart per measure, each on its own scale; `rows` are {name, sides: [{value, text}]}. */
function chart(name, rows) {
  const values = rows.flatMap((r) => r.sides.map((s) => s.value ?? 0));
  const top = name.endsWith("Rate") ? 1 : Math.max(...values, 0) || 1;
  return el("figure", { "data-measure": name }, el("h3", {}, TITLES[name]),
    ...rows.map((row) => el("div", { class: "pair" }, ...row.sides.map((side, i) => {
      const label = row.sides.length > 1 ? `${row.name ? `${row.name} ` : ""}${"AB"[i]}` : row.name;
      const bar = el("span", { class: `fill${i ? " b" : ""}` });
      bar.style.width = `${((side.value ?? 0) / top) * 100}%`;
      return el("div", { class: "bar", title: `${label} ${TITLES[name]}: ${side.text}` },
        el("span", { class: "name" }, label), el("span", { class: "track" }, bar), el("span", { class: "value" }, side.text));
    }))));
}

function measuresPage(data) {
  if (!data.commits.length) return [el("p", {}, "No runs yet. Start one with foundry run.")];
  const picker = (side, index) => {
    const select = el("select", { id: `commit-${side}` }, el("option", { value: "" }, "All commits"),
      ...data.commits.map((c) => el("option", { value: c.id }, `${short(c.id)} (${plural(c.runs)})`)));
    select.value = data.chosen[index] ?? "";
    select.addEventListener("change", () => choose(side, select.value));
    return el("label", {}, el("span", { class: `swatch ${side}` }), `${side.toUpperCase()} `, select);
  };
  const out = [el("div", { class: "filters" }, picker("a", 0), picker("b", 1),
    el("span", { class: "muted" }, data.chosen.length ? "Two definitions commits side by side" : "Choose two commits to compare"))];
  for (const flow of data.workflows) {
    const counts = data.chosen.length ? flow.runs.map((n, i) => `${"AB"[i]}: ${plural(n)}`).join(", ") : plural(flow.runs[0]);
    out.push(el("h2", {}, flow.workflow, " ", el("span", { class: "muted" }, counts)));
    out.push(el("div", { class: "charts" },
      ...Object.keys(flow.measures[0]).map((m) => chart(m, [{ name: "", sides: flow.measures.map((side) => side[m]) }]))));
    out.push(el("h3", {}, "Per step, average per execution"));
    out.push(el("div", { class: "charts" },
      ...Object.keys(flow.steps[0]?.measures[0] ?? {}).map((m) =>
        chart(m, flow.steps.map((s) => ({ name: s.step, sides: s.measures.map((side) => side[m]) }))))));
  }
  return out;
}

const chosen = { a: null, b: null };

function choose(side, commit) {
  chosen[side] = commit;
  refresh(true);
}

async function get(path) {
  const response = await fetch(path);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

async function measuresData() {
  if (chosen.a === null && chosen.b === null) {
    // Start with the two latest commits side by side.
    const { commits } = await get("/api/measures");
    [chosen.a, chosen.b] = commits.length > 1 ? [commits.at(-2).id, commits.at(-1).id] : ["", ""];
  }
  return get(`/api/measures?${new URLSearchParams(Object.entries(chosen).filter(([, v]) => v))}`);
}

let drawn = "";
let asked = 0;

/** Redraws only when what was read has changed, so that a chart under the pointer stays put. */
async function refresh(picked) {
  const mine = ++asked;
  const hash = location.hash || "#/runs";
  const run = /^#\/runs\/(.+)$/.exec(hash)?.[1];
  const page = hash === "#/measures" ? "measures" : run ? "run" : "runs";
  for (const name of ["runs", "measures"]) {
    document.getElementById(`nav-${name}`).toggleAttribute("aria-current", hash === `#/${name}`);
  }
  try {
    const data = page === "measures" ? await measuresData() : await get(run ? `/api/runs/${encodeURIComponent(run)}` : "/api/runs");
    if (mine !== asked) return;
    problem.hidden = true;
    const elapsing = page === "run" && data.current ? Math.floor(Date.now() / 1000) : 0;
    const next = JSON.stringify([hash, data, elapsing]);
    // A redraw would close a list being chosen from.
    if (next === drawn || (!picked && document.activeElement?.tagName === "SELECT")) return;
    drawn = next;
    const focused = document.activeElement?.id;
    main.replaceChildren(...{ runs: runsPage, run: runPage, measures: measuresPage }[page](data));
    if (focused) document.getElementById(focused)?.focus();
  } catch (error) {
    if (mine !== asked) return;
    problem.textContent = `Could not read: ${error.message}`;
    problem.hidden = false;
  }
}

const healthLine = document.getElementById("health");
async function health() {
  try {
    const { line, failing } = await get("/api/health");
    healthLine.textContent = line;
    healthLine.classList.toggle("bad", failing.length > 0);
  } catch {
    healthLine.textContent = "health unknown";
  }
}
setInterval(health, 5000);
health();

addEventListener("hashchange", () => refresh());
setInterval(() => refresh(), 1000);
refresh();
