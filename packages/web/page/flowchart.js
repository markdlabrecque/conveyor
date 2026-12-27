// The flow chart on a workflow's own page: where each box, arrow and label goes, the arrows' words, and the SVG.
// /api/workflows sends the grid and the moves; arrows here run only through the gaps between boxes, never across one.

const W = 136, H = 40, GAP = 34, LANE = 10, BASE = 22, MARGIN = 16, ROOM = 110;

const WHY = { asks: "protected file", approved: "allowed", declined: "declined", conflicts: "conflicts", merged: "merged", nothingNew: "nothing new", afterFix: "after a fix" };

/** An arrow's words; a plain next move has none. */
export function edgeLabel(e) {
  if (e.arm) return /needs_input$/.test(e.arm.on) ? (e.arm.value === "true" ? "has a question" : "no question") : e.arm.value ?? "else";
  const n = e.max !== undefined ? ` ×${e.max}` : "";
  return e.why === "fails" ? `fails${n}` : e.why === "notYet" ? `not yet${n}` : WHY[e.why] ?? "";
}

const ENDS = { start: "start", delivered: "delivered", needs_person: "needs a person" };

/** The main line: the stops top to bottom, and a dashed loop on each stop a failure sends back. */
function mainLine(stops) {
  const boxes = stops.map((s, i) => ({ id: s.id, who: s.who, text: s.id, x: MARGIN, y: MARGIN + i * (H + GAP), w: W, h: H }));
  const arrows = [];
  boxes.forEach((b, i) => {
    const next = boxes[i + 1];
    const cx = b.x + W / 2;
    if (next) arrows.push({ from: b.id, to: next.id, label: "", points: [[cx, b.y + H], [cx, next.y]] });
    const back = stops[i].back;
    if (back) {
      const x = b.x + W, y = b.y + H / 2;
      arrows.push({ from: b.id, to: b.id, back: true, label: `${back.step} ×${back.max}`, points: [[x, y - 8], [x + 24, y - 8], [x + 24, y + 8], [x, y + 8]], at: [x + 30, y + 4], anchor: "start" });
    }
  });
  return { width: MARGIN + W + ROOM, height: Math.max(0, MARGIN * 2 + boxes.length * (H + GAP) - GAP), boxes, arrows };
}

/** The full state machine on its grid. Between columns each arrow that changes row has its own lane. */
function fullChart(chart) {
  const nodes = new Map(chart.nodes.map((n) => [n.id, n]));
  const tagged = new Set(chart.edges.filter((e) => e.person).map((e) => e.from));
  const maxC = Math.max(0, ...chart.nodes.map((n) => n.col)), maxR = Math.max(0, ...chart.nodes.map((n) => n.row));
  const routes = chart.edges.filter((e) => nodes.has(e.from) && nodes.has(e.to)).map((e) => {
    const a = nodes.get(e.from), b = nodes.get(e.to);
    if (a !== b && a.col === b.col && b.row === a.row + 1) return { e, a, b, kind: "v", fs: "b", ts: "t" };
    if (a.row === b.row && Math.abs(a.col - b.col) === 1) return { e, a, b, kind: "h", fs: b.col > a.col ? "r" : "l", ts: b.col > a.col ? "l" : "r" };
    // Out of the side facing the gutter, along it, then into the target's side, or from the gap above it.
    const g = b.col < a.col ? a.col : a.col + 1;
    return { e, a, b, kind: "g", g, fs: g === a.col ? "l" : "r", ts: g === b.col ? "l" : g === b.col + 1 ? "r" : "t" };
  });

  // Ends on one side of a box spread out, in the order of where their other ends are.
  const sides = new Map();
  const add = (node, side, r, end, other) => {
    const k = `${node.id} ${side}`;
    if (!sides.has(k)) sides.set(k, []);
    sides.get(k).push({ r, end, other });
  };
  for (const r of routes) add(r.a, r.fs, r, "o1", r.b), add(r.b, r.ts, r, "o2", r.a);
  for (const [k, ends] of sides) {
    const across = /[tb]$/.test(k);
    ends.sort((p, q) => (across ? p.other.col - q.other.col : p.other.row - q.other.row) || (p.end < q.end ? -1 : 1));
    const step = ends.length > 1 ? Math.min(across ? 18 : 9, ((across ? W : H) - 12) / (ends.length - 1)) : 0;
    ends.forEach((x, i) => (x.r[x.end] = (i - (ends.length - 1) / 2) * step));
  }

  // Lanes in each column gutter, so that arrows running past the same rows do not share one; and spots in the row gaps.
  const lanes = new Map(), ends = new Map(), inGap = new Map();
  const spans = routes.filter((r) => r.kind === "g").map((r) => {
    const y1 = 2 * r.a.row, y2 = 2 * r.b.row - (r.ts === "t" ? 1 : 0);
    return { r, lo: Math.min(y1, y2), hi: Math.max(y1, y2) };
  });
  for (const { r, lo, hi } of spans.sort((p, q) => p.lo - q.lo)) {
    const used = ends.get(r.g) ?? [];
    r.lane = used.findIndex((end) => end < lo);
    if (r.lane < 0) r.lane = used.length;
    used[r.lane] = hi;
    ends.set(r.g, used);
    lanes.set(r.g, used.length);
    if (r.ts === "t") inGap.set(r.b.row, (r.slot = inGap.get(r.b.row) ?? 0) + 1);
  }
  const gutter = (g) => BASE + (lanes.get(g) ?? 0) * LANE;
  const colX = [MARGIN];
  for (let c = 1; c <= maxC; c++) colX[c] = colX[c - 1] + W + gutter(c);
  const gap = (row) => GAP + Math.max(0, (inGap.get(row) ?? 0) - 2) * 6;
  const rowY = [MARGIN];
  for (let r = 1; r <= maxR; r++) rowY[r] = rowY[r - 1] + H + gap(r);

  const boxes = chart.nodes.map((n) => ({
    id: n.id, who: n.who, text: ENDS[n.who] ?? n.label ?? n.id, x: colX[n.col], y: rowY[n.row], w: W, h: H, ...(tagged.has(n.id) && { tag: true }),
  }));
  const at = (n, side, off) => {
    const x = colX[n.col], y = rowY[n.row];
    return side === "r" ? [x + W, y + H / 2 + off] : side === "l" ? [x, y + H / 2 + off] : side === "t" ? [x + W / 2 + off, y] : [x + W / 2 + off, y + H];
  };
  const gapY = (k) => (rowY[k] ?? MARGIN) - gap(k) / 2 + 4;
  const arrows = routes.map((r) => {
    const p = at(r.a, r.fs, r.o1), q = at(r.b, r.ts, r.o2);
    const arrow = { from: r.e.from, to: r.e.to, label: edgeLabel(r.e), ...(r.e.back && { back: true }) };
    if (r.kind === "v") {
      const mid = (p[1] + q[1]) / 2;
      return { ...arrow, points: [p, [p[0], mid], [q[0], mid], q], at: [Math.max(p[0], q[0]) + 6, mid + 4], anchor: "start" };
    }
    if (r.kind === "h") {
      const mid = (p[0] + q[0]) / 2;
      return { ...arrow, points: [p, [mid, p[1]], [mid, q[1]], q], at: [mid, rowY[r.a.row] - 6], anchor: "middle" };
    }
    const lx = colX[r.g - 1] + W + BASE / 2 + r.lane * LANE;
    const points = r.ts === "t"
      ? (() => { const gy = rowY[r.b.row] - gap(r.b.row) + 8 + r.slot * 6; return [p, [lx, p[1]], [lx, gy], [q[0], gy], q]; })()
      : [p, [lx, p[1]], [lx, q[1]], q];
    // The words go in a row gap the arrow passes, nearest its middle.
    const lo = Math.min(r.a.row, r.b.row), hi = Math.max(r.a.row, r.b.row);
    const rows = [];
    for (let k = lo + 1; k <= hi; k++) rows.push(k);
    if (r.ts === "t" && !rows.includes(r.b.row)) rows.push(r.b.row);
    if (!rows.length) rows.push(Math.max(1, r.a.row));
    const middle = (lo + hi + 1) / 2;
    rows.sort((x, y) => Math.abs(x - middle) - Math.abs(y - middle));
    return { ...arrow, points, at: [lx + 4, gapY(rows[0])], anchor: "start", gaps: rows.map(gapY) };
  });
  // Words that would cover others in the same gap go to the next gap the arrow passes, or else further right.
  const taken = new Map();
  const free = (x, y, w) => !(taken.get(y) ?? []).some(([a, b]) => x < b && a < x + w);
  for (const a of arrows.filter((a) => a.label)) {
    const w = a.label.length * 6 + 6;
    let [x, y] = a.at;
    if (a.anchor === "middle") [x, a.anchor] = [x - w / 2, "start"];
    y = (a.gaps ?? [y]).find((g) => free(x, g, w)) ?? y;
    while (!free(x, y, w)) x = Math.max(...taken.get(y).filter(([p, q]) => x < q && p < x + w).map(([, q]) => q)) + 2;
    taken.set(y, [...(taken.get(y) ?? []), [x, x + w]]);
    a.at = [x, y];
    delete a.gaps;
  }
  const right = Math.max(0, ...[...taken.values()].flat().map(([, q]) => q + MARGIN));
  return { width: Math.max(colX[maxC] + W + gutter(maxC + 1) + ROOM, right), height: rowY[maxR] + H + MARGIN, boxes, arrows };
}

/** Where everything goes, in one view: "main" for the main line, "full" for the full state machine. */
export function geometry(line, view) {
  return view === "full" ? fullChart(line.chart ?? { nodes: [], edges: [] }) : mainLine(line.stops ?? []);
}

/** The chart as SVG. Boxes are buttons; `choose(id)` is called with the box chosen by click, Enter or Space. */
export function drawChart(g, { chosen, choose, idOf, title }) {
  const s = (tag, attributes = {}, ...children) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    node.append(...children);
    return node;
  };
  const head = (id, cls) => s("marker", { id, viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto" }, s("path", { d: "M0 0L8 4L0 8z", class: cls }));
  const root = s("svg", { class: "wl-svg", width: g.width, height: g.height, viewBox: `0 0 ${g.width} ${g.height}`, role: "group", "aria-label": title },
    s("defs", {}, head("wl-head", "wl-head"), head("wl-head-on", "wl-head wl-on")));
  for (const a of g.arrows) {
    const on = a.from === chosen;
    root.append(s("path", { d: `M${a.points.map((p) => p.join(" ")).join("L")}`, class: `wl-e${a.back ? " wl-dash" : ""}${on ? " wl-on" : ""}`, "marker-end": `url(#${on ? "wl-head-on" : "wl-head"})` }));
  }
  for (const b of g.boxes) {
    const end = !["agent", "person", "machine"].includes(b.who);
    const box = s("g", { class: `wl-n wl-${b.who}${b.id === chosen ? " wl-on" : ""}`, id: idOf(b.id), role: "button", tabindex: 0, "aria-pressed": b.id === chosen },
      s("rect", { x: b.x, y: b.y, width: b.w, height: b.h, rx: end ? b.h / 2 : 8 }),
      s("text", { x: b.x + b.w / 2, y: b.y + (b.tag ? 16 : b.h / 2 + 4.5) }, b.text));
    if (b.tag) box.append(s("rect", { class: "wl-tag", x: b.x + 22, y: b.y + 22, width: b.w - 44, height: 14, rx: 7 }), s("text", { class: "wl-tag", x: b.x + b.w / 2, y: b.y + 32 }, "needs a person"));
    box.addEventListener("click", () => choose(b.id));
    box.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      choose(b.id);
    });
    root.append(box);
  }
  for (const a of g.arrows.filter((a) => a.label)) root.append(s("text", { class: `wl-l${a.from === chosen ? " wl-on" : ""}`, x: a.at[0], y: a.at[1], "text-anchor": a.anchor }, a.label));
  return root;
}
