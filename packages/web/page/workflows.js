// The Workflows page: one line per workflow, its steps in order as stops on a belt, with the projects that use it.
// /api/workflows works the steps out from the loaded definitions; this page holds only the wording. It only shows them;
// text reaches the page through textContent alone.

export const WORKFLOWS_NOTE = "Custom workflows belong to one project and are not shared. "
  + "To use one in another project, copy its file into that project's workflows by hand.";

/** The known steps, in the order their columns run. Any other step goes in right after the stop before it. */
export const ORDER = ["baseline", "plan", "approve", "implement", "verify", "browse", "checks", "review", "update", "deliver"];

export const times = (n) => (n === 1 ? "once" : `at most ${n} times`);
const AGAIN = "It looks again after the review.";
const PROTECTED = "If the change touches a protected file the plan did not list, a person is asked.";

/** What each known step does, and what happens when it fails, from its stop. */
const STEPS = {
  baseline: () => ["Runs the project's checks on the code as it is, so that old failures are not held against the change."],
  plan: (b) => [
    "Reads the ticket and writes a plan.", "If the plan has a question, it waits for an answer, then the plan is made again with it.",
    b && `If the plan still has a question, it asks again, ${times(b.max)}, then a person is needed.`,
  ],
  approve: (b, s) => [
    s.auto ? "Goes on by itself when the plan lists no protected files; otherwise a person approves the plan, or rejects it with a reason."
      : "A person approves the plan, or rejects it with a reason.",
    b && `A rejected plan is made again from the reason, ${times(b.max)}.`,
  ],
  implement: () => ["Makes the change the plan describes."],
  verify: (b, s) => ["Runs the project's checks on the change.", b && `If they fail, an agent fixes the change and they run again, ${times(b.max)}.`, s.asks && PROTECTED],
  browse: (b) => ["Photographs the old and the new version of the app in a browser.", b && `If the new version does not start, an agent fixes it, ${times(b.max)}.`, AGAIN],
  checks: (b) => ["Tests the ticket's points in the browser, with checks an agent writes.", b && `If a point is not met, an agent fixes it, ${times(b.max)}.`, AGAIN],
  review: (b) => ["A second agent reads the change and names what must be fixed.", b && `A blocking finding is fixed ${times(b.max)}, and the checks run again.`],
  update: (b) => ["Merges in the newest target branch, so that the merge request opens fitting it.", b && `If that breaks something, an agent mends it, ${times(b.max)}.`],
  deliver: () => ["Opens the merge request."],
};
const DOES = { agent: "An agent does this step.", person: "Waits for a person.", machine: "Conveyor runs this step." };
const AUTO_BY = "done by a person when the plan lists protected files";
const DONE_BY = { agent: "done by an agent", person: "done by a person", machine: "done by Conveyor" };

/** A stop's sentences: what it does first, then what happens when it fails. A step the page does not know says who does it. */
export function explain(stop) {
  const known = Object.hasOwn(STEPS, stop.id) ? STEPS[stop.id] : null;
  const back = stop.back && `If it fails, it goes back to ${stop.back.step}, ${times(stop.back.max)}.`;
  const [does, ...ifs] = known ? known(stop.back, stop) : [DOES[stop.who] ?? DOES.machine, back, stop.asks && PROTECTED];
  return { does, ifs: ifs.filter(Boolean) };
}

/** The columns every card shares: the known order with each other step after the stop before it, only those some card uses. */
export function columns(lines) {
  const cols = [...ORDER];
  for (const line of lines) {
    line.stops.forEach((stop, i) => {
      if (!cols.includes(stop.id)) cols.splice(i ? cols.indexOf(line.stops[i - 1].id) + 1 : 0, 0, stop.id);
    });
  }
  return cols.filter((id) => lines.some((line) => line.stops.some((s) => s.id === id)));
}

function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.flat().filter((c) => c !== null && c !== false && c !== undefined));
  return node;
}

function svg(tag, attributes, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

const ICONS = {
  agent: "M3 13l1-3.2L11 2.8l2.2 2.2-7 7z", person: "M8 7.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2zM3 13.6c.5-2.6 2.4-4 5-4s4.5 1.4 5 4",
  machine: "M3 8h10M8 3v10", baseline: "M4 13.5V2.5h7.5L9.5 5.5l2 3H4", verify: "m3 8.5 3.2 3L13 4.5", checks: "m3 8.5 3.2 3L13 4.5",
  browse: "M2.5 5h2.6l1.2-1.7h3.4L10.9 5h2.6v7.5h-11zM8 10.6a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  update: "M4.5 2.5v11M4.5 11c0-4 7-2 7-6.5M9.4 6.2l2.1-2.2 2.1 2.2", deliver: "M2.5 8h10.5M9 4l4 4-4 4",
};

/** The step open on each card, by line, kept across redraws. */
const open = new Map();
const keyOf = (line) => (line.source === "custom" ? `${line.projects[0]?.id}/${line.slug}` : line.slug);
const idOf = (key, step) => `wl-${key.replace(/[^\w-]/g, "_")}-${step}`;
/** A slug may break after a hyphen. */
const slug = (s) => h("span", { class: "wl-code" }, s.split(/(?<=-)/).flatMap((part, i) => (i ? [h("wbr"), part] : [part])));
const list = (items) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]);

function card(line, lines, cols) {
  const key = keyOf(line);
  const source = line.source === "custom" ? `Custom to ${line.projects[0]?.id}` : "Shared";
  const head = h("div", { class: "wl-fh" },
    h("div", {}, h("h3", {}, line.title), slug(line.slug), h("span", { class: "wl-src" }, source)),
    h("ul", { class: "wl-riders", "aria-label": "Projects that use it" }, line.projects.map((p) => h("li", { class: p.paused ? "wl-box wl-paused" : "wl-box" },
      p.id, p.paused ? h("small", {}, "paused") : null, !p.default && p.labels.length ? h("small", {}, p.labels.join(", ")) : null))));
  if (line.missing) return h("section", { class: "wl-flow" }, head, h("p", { class: "bad wl-skips" }, "not defined"));

  const track = h("ol", { class: "wl-track", "aria-label": `Steps of ${line.title}` });
  track.style.setProperty("--wl-cols", String(cols.length));
  const under = h("div");
  const stops = new Map();
  let panels = [];
  const place = () => {
    panels.forEach((p) => p.remove());
    panels = [];
    for (const { button } of stops.values()) button.setAttribute("aria-expanded", "false");
    const at = stops.get(open.get(key));
    if (!at) return;
    at.button.setAttribute("aria-expanded", "true");
    const { does, ifs } = explain(at.stop);
    const make = (where) => h("div", { class: `wl-what wl-${where}` },
      h("div", {}, h("b", {}, at.stop.id), h("span", { class: "wl-who" }, at.stop.auto ? AUTO_BY : DONE_BY[at.stop.who] ?? DONE_BY.machine)),
      h("div", {}, h("p", {}, does), ifs.map((text) => h("p", { class: "wl-if" }, text))));
    // Both are drawn; the container rule on main shows the one that fits.
    panels = [make("in"), make("out")];
    at.li.append(panels[0]);
    under.append(panels[1]);
  };
  for (const stop of line.stops) {
    const button = h("button", { type: "button", id: idOf(key, stop.id), "aria-expanded": "false" },
      h("span", { class: "wl-disc" }, svg("svg", { viewBox: "0 0 16 16", "aria-hidden": "true" },
        svg("path", { d: ICONS[stop.id] ?? ICONS[stop.who] ?? ICONS.machine }))),
      h("b", {}, stop.id), stop.back ? h("span", { class: "wl-back" }, `${stop.back.step} ×${stop.back.max}`) : null);
    const li = h("li", { class: `wl-stop wl-${stop.who}` }, button);
    li.style.setProperty("--wl-col", String(cols.indexOf(stop.id) + 1));
    button.addEventListener("click", () => {
      if (open.get(key) === stop.id) open.delete(key); else open.set(key, stop.id);
      place();
    });
    stops.set(stop.id, { stop, button, li });
    track.append(li);
  }
  place();

  const notes = [];
  if (!line.projects.some((p) => p.default)) {
    const first = line.projects[0];
    const base = first && lines.find((l) => l.projects.some((p) => p.id === first.id && p.default));
    const left = base ? base.stops.map((s) => s.id).filter((id) => !line.stops.some((s) => s.id === id)) : [];
    if (left.length) notes.push(`Leaves out ${list(left)}.`);
    const labels = [...new Set(line.projects.flatMap((p) => p.labels))];
    if (labels.length) notes.push(`Only for tickets labelled ${labels.join(", ")}.`);
  }
  return h("section", { class: "wl-flow" }, head, track, under, notes.length ? h("p", { class: "wl-skips" }, notes.join(" ")) : null);
}

export function workflowsPage(data) {
  const lines = data.lines ?? [];
  const cols = columns(lines);
  const errors = data.loadErrors?.length
    ? [h("p", { class: "bad" }, "Problems loading the definitions:"), h("ul", {}, data.loadErrors.map((e) => h("li", {}, e)))] : [];
  const key = h("p", { class: "wl-key" },
    h("span", {}, h("i", { class: "wl-agent" }), "An agent works"), h("span", {}, h("i", { class: "wl-person" }), "Waits for a person"),
    h("span", {}, h("i", { class: "wl-machine" }), "Conveyor checks or delivers"), h("span", {}, "↺ goes back, at most this many times"));
  return [
    h("h2", {}, "Workflows"),
    h("p", { class: "lead" }, "The line each project's tickets go down. Choose a step to see what it does."),
    key,
    ...errors,
    ...(lines.length ? lines.map((line) => card(line, lines, cols)) : [h("p", { class: "muted" }, "No projects are defined.")]),
    h("p", { class: "wl-foot" }, WORKFLOWS_NOTE),
  ];
}
