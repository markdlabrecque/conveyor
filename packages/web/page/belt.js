// The Now page's conveyor: one box per ticket above the cards. The page is redrawn
// whole whenever its data changes, so the boxes live here, outside it, and are put
// back on each new line. A move plays on the old page, box first; the cards follow
// after the redraw. A conveyor only runs forward: a box going back is craned.
import { boxLabel, boxTone, ticketKey } from "./now.js";

/** The boxes a station shows; any more are counted as "+N". */
export const SPOTS = 3;
/** More changes than this at once (a laptop waking) are drawn without moving. */
const MOST = 4;

/**
 * Where each box stands: a box takes a free spot when it arrives at a station and keeps it until it leaves, so
 * that the others never shuffle. `held` is what this answered before; the longest wait is given a spot first.
 */
export function assignSpots(held, tickets) {
  const next = new Map();
  const taken = new Set();
  const spotOf = (t) => {
    const was = held.get(ticketKey(t));
    return was && was.station === t.station ? was.spot : null;
  };
  for (const t of tickets) if (spotOf(t) !== null) taken.add(`${t.station}:${spotOf(t)}`);
  for (const t of tickets.toSorted((a, b) => a.since - b.since)) {
    let spot = spotOf(t);
    for (let free = 0; spot === null && free < SPOTS; free++) {
      if (!taken.has(`${t.station}:${free}`)) taken.add(`${t.station}:${(spot = free)}`);
    }
    next.set(ticketKey(t), { station: t.station, spot });
  }
  return next;
}

/** What moved between two reads: tickets that left first, then those that changed station or are new. */
export function changes(held, tickets, lastMerged) {
  const now = new Set(tickets.map(ticketKey));
  const merged = lastMerged && ticketKey(lastMerged);
  const gone = [...held.keys()].filter((key) => !now.has(key)).map((key) => ({ key, kind: key === merged ? "merged" : "gone" }));
  const moved = tickets.flatMap((t) => {
    const key = ticketKey(t);
    const was = held.get(key);
    if (!was) return [{ key, kind: "enter" }];
    return was.station === t.station ? [] : [{ key, kind: t.station > was.station ? "forward" : "back" }];
  });
  return [...gone, ...moved];
}

/** A CSS-style cubic bezier: progress in, eased progress out. */
function bezier(x1, y1, x2, y2) {
  const at = (a, b, u) => 3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u * u * b + u ** 3;
  return (p) => {
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    let low = 0, high = 1;
    for (let i = 0; i < 24; i++) {
      const mid = (low + high) / 2;
      if (at(x1, x2, mid) < p) low = mid;
      else high = mid;
    }
    return at(y1, y2, low);
  };
}

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const cardOf = (key) => document.querySelector(`.token[data-key="${CSS.escape(key)}"]`);

function html(tag, cls) {
  const node = document.createElement(tag);
  node.className = cls;
  return node;
}
function svg(tag, attributes) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

/** Runs a Web Animation to its end; one cancelled by leaving the page simply ends. */
const play = (node, frames, options) => node.animate(frames, options).finished.catch(() => {});
const moveTo = (x, y, turn = 0) => `translate(${x}px, ${y}px) rotate(${turn}deg)`;
const highlight = (key, on) => {
  cardOf(key)?.classList.toggle("hi", on);
  boxes.get(key)?.node.classList.toggle("hi", on);
};

const boxes = new Map();
let held = new Map();
let line = null;
let deck = null;
let belt = null;
let resized = null;
let playing = false;
/** Counts up to call off what is playing. */
let run = 0;

export const busy = () => playing;

/** Calls off any motion, as when the reader goes to another page. */
export function stop() {
  run++;
  playing = false;
  for (const node of deck?.querySelectorAll(".crane") ?? []) node.remove();
  for (const node of deck?.getAnimations({ subtree: true }) ?? []) node.cancel();
}

function build() {
  deck = html("div", "deck");
  belt = html("div", "belt");
  belt.setAttribute("aria-hidden", "true");
  belt.append(html("div", "tread"), html("i", "wheel start"), html("i", "wheel end"));
  deck.append(belt);
  resized = new ResizeObserver(() => { if (!playing) place(); });
}

function makeBox(key) {
  const node = html("button", "crate");
  node.type = "button";
  node.id = `c-${key}`;
  node.addEventListener("mouseenter", () => highlight(key, true));
  node.addEventListener("mouseleave", () => highlight(key, false));
  node.addEventListener("focus", () => highlight(key, true));
  node.addEventListener("blur", () => highlight(key, false));
  node.addEventListener("click", () => cardOf(key)?.scrollIntoView({ block: "center", behavior: still() ? "auto" : "smooth" }));
  deck.append(node);
  const box = { node, x: 0, y: 0 };
  boxes.set(key, box);
  return box;
}

function paint(box, ticket) {
  box.node.className = `crate ${boxTone(ticket)}`;
  box.node.textContent = boxLabel(ticket);
  box.node.setAttribute("aria-label", `Show the card of ${ticket.project} ${ticket.ticket}: ${ticket.title}`);
}

/** The line's metrics. It runs down the page when the column is narrow. */
function layout() {
  const stations = [...line.querySelectorAll(".station")];
  const down = stations[1].offsetTop > stations[0].offsetTop;
  const apart = down ? 36 : Math.min(46, Math.floor(stations[0].offsetWidth / 3));
  return {
    stations, down, apart,
    /** Where a box's top middle goes; a box with no spot goes to the station's middle. */
    point(station, spot) {
      const s = stations[station];
      if (down) return { x: s.offsetLeft + 18, y: s.offsetTop + (spot ?? 0) * apart };
      return { x: Math.round(s.offsetLeft + s.offsetWidth / 2 + [0, -apart, apart][spot ?? 0]), y: 8 };
    },
  };
}

function set(box, { x, y }) {
  box.x = x;
  box.y = y;
  box.node.style.transform = moveTo(x, y);
}

/** Puts every box at its place without moving it, and draws the belt to fit. */
function place() {
  if (!line?.isConnected) return;
  const at = layout();
  line.classList.toggle("down", at.down);
  deck.style.setProperty("--box", `${Math.min(42, at.apart - 3)}px`);
  const last = at.stations.at(-1);
  belt.style.height = at.down ? `${last.offsetTop + 32}px` : "";
  for (const node of deck.querySelectorAll(".belt-more")) node.remove();
  const over = at.stations.map(() => 0);
  for (const [key, box] of boxes) {
    const where = held.get(key);
    box.node.hidden = where.spot === null;
    if (where.spot === null) over[where.station]++;
    set(box, at.point(where.station, where.spot));
  }
  over.forEach((count, station) => {
    if (!count) return;
    const more = html("span", "belt-more");
    more.textContent = `+${count}`;
    const { x, y } = at.point(station, 0);
    more.style.transform = moveTo(x + (at.down ? 24 : 0), at.down ? y + SPOTS * at.apart - 6 : 44);
    deck.append(more);
  });
}

/** Puts the boxes on a newly drawn line; a quiet mount (a filter changing) moves, adds and removes them without motion. */
export function mount(next, tickets, { quiet = false } = {}) {
  if (!deck) build();
  const before = new Map([...boxes].map(([key, box]) => [key, { x: box.x, y: box.y }]));
  const returning = line?.isConnected;
  resized.disconnect();
  line = next;
  line.append(deck);
  held = assignSpots(held, tickets);
  for (const [key, box] of boxes) {
    if (held.has(key)) continue;
    box.node.remove();
    boxes.delete(key);
  }
  for (const ticket of tickets) {
    const key = ticketKey(ticket);
    paint(boxes.get(key) ?? makeBox(key), ticket);
    const card = cardOf(key);
    card?.addEventListener("mouseenter", () => highlight(key, true));
    card?.addEventListener("mouseleave", () => highlight(key, false));
  }
  place();
  resized.observe(line);
  // Down the page, a station's boxes shift with the cards above them: they glide there with the cards.
  if (!quiet && returning !== undefined && line.classList.contains("down") && !still()) {
    for (const [key, box] of boxes) {
      const was = before.get(key);
      if (was && (was.x !== box.x || was.y !== box.y)) {
        play(box.node, [{ transform: moveTo(was.x, was.y) }, { transform: moveTo(box.x, box.y) }], { duration: 500, easing: "cubic-bezier(.4, 0, .2, 1)" });
      }
    }
  }
}

/** Turns the belt under a box going forward. */
function turnBelt(duration, down) {
  const options = { duration, easing: "cubic-bezier(.45, 0, .25, 1)" };
  play(belt.querySelector(".tread"), [{ backgroundPosition: "0 0" }, { backgroundPosition: down ? "0 168px" : "168px 0" }], options);
  for (const wheel of belt.querySelectorAll(".wheel")) play(wheel, [{ transform: "rotate(0deg)" }, { transform: "rotate(720deg)" }], options);
}

/**
 * The crane: a rail comes down with a trolley on it, and the box swings under the trolley on a cable like a
 * pendulum. Down the page the rail hangs above the new place and the cable winches the box up to it.
 */
function crane(box, to, down) {
  const DROP = bezier(.3, 1.35, .55, 1), HEAVE = bezier(.55, 0, .3, 1), TRAVEL = bezier(.55, 0, .3, 1), SET = bezier(.4, 0, .25, 1), AWAY = bezier(.55, -.3, .7, .4);
  const from = { x: box.x, y: box.y };
  const rail = down ? to.y - 60 : to.y - 86;
  const carry = down ? 20 : 56;
  const root = html("div", "crane");
  root.setAttribute("aria-hidden", "true");
  const drawing = svg("svg", { width: 1, height: 1 });
  root.append(drawing);
  deck.append(root);
  const low = Math.min(from.x, to.x) - (down ? 14 : 70), high = Math.max(from.x, to.x) + (down ? 60 : 70);
  const beam = svg("g", {});
  beam.append(
    svg("rect", { x: low, y: rail - 13, width: high - low, height: 7, rx: 3.5 }),
    svg("path", { class: "strut", d: `M${low + 10} ${rail - 13}v-14M${high - 10} ${rail - 13}v-14` }));
  const cable = svg("path", { class: "cable" });
  const trolley = svg("g", {});
  trolley.append(svg("rect", { x: -15, y: -9, width: 30, height: 13, rx: 4 }), svg("circle", { cx: -8, cy: -10, r: 4 }), svg("circle", { cx: 8, cy: -10, r: 4 }));
  const left = svg("path", { class: "claw", d: "M-3 0Q-17 1-14 12l4-1" });
  const right = svg("path", { class: "claw", d: "M3 0Q17 1 14 12l-4-1" });
  const hook = svg("g", {});
  const eye = svg("g", {});
  eye.append(svg("rect", { x: -4.5, y: -4.5, width: 9, height: 9, rx: 4.5 }));
  hook.append(eye, left, right);
  drawing.append(beam, cable, trolley, hook);

  // The ends of the parts, in seconds: drop, grab, lift, travel, set down, leave.
  const A = .6, B = .78, C = 1.3, D = 2.55, E = 3.1, F = 3.65, STEP = 1 / 240;
  const part = (s, a, b) => Math.min(1, Math.max(0, (s - a) / (b - a)));
  const trolleyAt = (s) => from.x + (to.x - from.x) * TRAVEL(part(s, C, D));
  const swing = 2 * Math.PI / .85;
  let simulated = 0, angle = 0, speed = 0, last = null, clock = 0, landed = false;

  return new Promise((done) => {
    function frame(now) {
      // stop() takes the crane away; a later move leaves this one to finish leaving.
      if (!root.isConnected) return done();
      clock += last === null ? 0 : Math.min(.05, (now - last) / 1000);
      last = now;
      while (simulated < clock) {
        simulated += STEP;
        const pull = (trolleyAt(simulated + STEP) - 2 * trolleyAt(simulated) + trolleyAt(simulated - STEP)) / STEP ** 2;
        speed += (-swing * swing * angle - 1.5 * speed - swing * swing * pull / 6500) * STEP;
        angle += speed * STEP;
        // The jolt of leaving the ground.
        if (simulated - STEP < B && simulated >= B) speed += .9;
      }
      const s = clock;
      // Still until lifted, and settled by the time it is set down.
      const a = angle * part(s, B, B + .35) * (1 - part(s, D, E));
      const up = TRAVEL(part(s, C, D));
      let y;
      if (s < A) y = rail + 10 + (from.y - rail - 10) * DROP(part(s, 0, A));
      else if (s < C) y = from.y - carry * HEAVE(part(s, B, C));
      else if (s < D) y = from.y - carry + (to.y - from.y) * up - 14 * 4 * up * (1 - up);
      else if (s < E) y = to.y - carry + carry * SET(part(s, D, E));
      else y = to.y + (rail - 30 - to.y) * AWAY(part(s, E, F));
      const x = trolleyAt(s);
      const length = y - rail;
      // A long cable swings no wider than a short one; down the page the box also bows out past the others.
      const reach = Math.min(length, 90);
      const hx = x + reach * Math.sin(a) + (down ? 34 * 4 * up * (1 - up) : 0);
      const hy = y - (down ? 0 : length * (1 - Math.cos(a)));
      const turn = -a * 180 / Math.PI;
      const open = s < A ? 1 : s < B ? 1 - part(s, A, B) : part(s, E, E + .15);
      left.setAttribute("transform", `rotate(${open * 38} -3 0)`);
      right.setAttribute("transform", `rotate(${-open * 38} 3 0)`);
      trolley.setAttribute("transform", `translate(${x} ${rail})`);
      hook.setAttribute("transform", `translate(${hx} ${hy - 4}) rotate(${turn})`);
      cable.setAttribute("d", `M${x} ${rail}Q${(x + hx) / 2 - speed * 5} ${(rail + hy) / 2} ${hx} ${hy - 4}`);
      const arrive = DROP(part(s, 0, .4)), leave = part(s, E + .2, F);
      root.style.transform = `translateY(${(1 - arrive) * -34 - leave * 34}px)`;
      root.style.opacity = String(Math.min(part(s, 0, .25), 1 - leave));
      if (s >= B && s < E) box.node.style.transform = moveTo(hx, hy, turn);
      if (s >= E && !landed) {
        landed = true;
        set(box, to);
        done();
      }
      if (s < F) requestAnimationFrame(frame);
      else root.remove();
    }
    requestAnimationFrame(frame);
  });
}

/**
 * Moves the boxes to where a new read puts them, on the page still showing the old one, one after another. The
 * card of a ticket that leaves fades after its box. Resolves when the page may be redrawn.
 */
export async function advance({ tickets, lastMerged }) {
  if (!line?.isConnected || still() || document.hidden) return;
  const moves = changes(held, tickets, lastMerged);
  if (!moves.length || moves.length > MOST) return;
  const mine = ++run;
  playing = true;
  // Whatever happens, the page must be free to redraw again.
  try {
    const next = assignSpots(held, tickets);
    const at = layout();
    const byKey = new Map(tickets.map((t) => [ticketKey(t), t]));
    for (const { key, kind } of moves) {
      if (mine !== run) return;
      const where = next.get(key);
      const to = where && at.point(where.station, where.spot);
      if (kind === "merged" || kind === "gone") {
        const box = boxes.get(key);
        if (kind === "merged" && !box.node.hidden) {
          turnBelt(900, at.down);
          const off = at.down ? { x: box.x + 34, y: box.y + 110 } : { x: box.x + 110, y: box.y + 34 };
          await play(box.node, [
            { transform: moveTo(box.x, box.y), opacity: 1 },
            { transform: moveTo(at.down ? box.x : off.x - 30, at.down ? off.y - 30 : box.y), opacity: 1, offset: .7 },
            { transform: moveTo(off.x, off.y, 50), opacity: 0 },
          ], { duration: 900, easing: "ease-in" });
        } else await play(box.node, [{ opacity: 1 }, { opacity: 0 }], { duration: 300 });
        // Called off (a filter changing): the next mount takes the box away or keeps it.
        if (mine !== run) return;
        box.node.remove();
        boxes.delete(key);
        held.delete(key);
        const card = cardOf(key);
        if (card) await play(card, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(14px) scale(.96)" }], { duration: 380, fill: "forwards" });
      } else if (kind === "enter") {
        const box = makeBox(key);
        paint(box, byKey.get(key));
        box.node.hidden = where.spot === null;
        set(box, to);
        await play(box.node, [{ transform: moveTo(to.x, to.y - 60), opacity: 0 }, { transform: moveTo(to.x, to.y), opacity: 1 }], { duration: 500, easing: "cubic-bezier(.5, 0, .8, 1)" });
        held.set(key, where);
      } else {
        const box = boxes.get(key);
        box.node.hidden = false;
        box.node.classList.add("moving");
        if (kind === "back") await crane(box, to, at.down);
        else {
          const stations = where.station - held.get(key).station;
          const from = moveTo(box.x, box.y);
          set(box, to);
          const duration = 700 + stations * 350;
          turnBelt(duration, at.down);
          await play(box.node, [{ transform: from }, { transform: moveTo(to.x, to.y) }], { duration, easing: "cubic-bezier(.45, 0, .25, 1)" });
        }
        if (mine !== run) return;
        paint(box, byKey.get(key));
        box.node.hidden = where.spot === null;
        held.set(key, where);
      }
    }
  } finally {
    if (mine === run) playing = false;
  }
}

/** Where each card is on the document, to glide from after a redraw. */
export function cardPlaces(root) {
  return new Map([...root.querySelectorAll(".line .token[data-key]")].map((card) => {
    const { left, top } = card.getBoundingClientRect();
    return [card.dataset.key, { left: left + scrollX, top: top + scrollY }];
  }));
}

/** Each card follows its box: along a curve from where it was, leaning into the turn. A new card drops in. */
export function glide(root, before) {
  if (still()) return;
  for (const card of root.querySelectorAll(".line .token[data-key]")) {
    const was = before.get(card.dataset.key);
    if (!was) {
      play(card, [{ opacity: 0, transform: "translateY(-14px)" }, { opacity: 1, transform: "none" }], { duration: 450, easing: "ease-out" });
      continue;
    }
    const box = card.getBoundingClientRect();
    const dx = was.left - box.left - scrollX, dy = was.top - box.top - scrollY;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    // Another station, rather than closing a gap in its own.
    const travels = Math.abs(dx) > 1;
    const lift = travels ? -Math.min(90, 30 + Math.abs(dx) * .15) : 0;
    const ease = travels ? bezier(.55, -.15, .25, 1.18) : bezier(.4, 0, .2, 1);
    const frames = Array.from({ length: 31 }, (_, i) => {
      const q = ease(i / 30), r = 1 - q;
      const x = r * r * dx + r * q * dx, y = r * r * dy + 2 * r * q * (dy * .5 + lift);
      const turn = travels ? -Math.sign(dx) * 4 * Math.sin(Math.PI * i / 30) : 0;
      return { transform: moveTo(x, y, turn) };
    });
    if (travels) card.classList.add("travels");
    play(card, frames, { duration: travels ? 900 : 500 }).then(() => card.classList.remove("travels"));
  }
}
