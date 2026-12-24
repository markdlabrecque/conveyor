// The Ask panel beside every page. It lives outside <main>, so the page's
// refresh never touches what is being typed. An answer reaches the page through
// text nodes alone; its only links are to runs' own pages.
import { events, pieces } from "./answer.js";

const panel = document.getElementById("ask");
const toggle = document.getElementById("ask-toggle");

const READS = {
  now: "what is happening now", find_runs: "the list of runs", run_story: "the story of a run", step_detail: "one step of a run",
  search_log: "a run's log", measures: "the measures", guide: "Conveyor's guide", settings: "project settings",
};

function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.filter((c) => c !== null));
  return node;
}
const money = (usd) => `$${usd.toFixed(2)}`;

const spent = h("p", { class: "muted", id: "ask-spent" });
const fresh = h("button", { type: "button" }, "New conversation");
const fold = h("button", { type: "button" }, "Fold away");
const examples = h("div", { class: "ask-examples", role: "group", "aria-label": "Example questions" });
const log = h("div", { class: "ask-log", role: "region", "aria-label": "Conversation", tabindex: "0" });
/** What a screen reader is told: each record read, then the whole answer once. */
const spoken = h("p", { class: "unseen", role: "status" });
const about = h("p", { class: "muted" });
const input = h("textarea", { id: "ask-question", rows: "3", maxlength: "4000", placeholder: "Ask a question" });
const send = h("button", { type: "submit" }, "Ask");
const stop = h("button", { type: "button" }, "Stop");
const form = h("form", {}, h("label", { for: "ask-question", class: "unseen" }, "Question about Conveyor"), input,
  h("div", { class: "ask-buttons" }, send, stop, fresh), about);

panel.append(h("div", { class: "ask-head" }, h("h2", { id: "ask-title" }, "Ask about Conveyor"), fold), examples, log, form, spent, spoken);

let session = null;
/** The question under way: its `AbortController`, or null. */
let asking = null;
let runs = [];

const openRun = () => /^#\/runs\/([\w-]+)$/.exec(location.hash)?.[1] ?? null;

function setOpen(open) {
  panel.hidden = !open;
  document.body.classList.toggle("ask-open", open);
  toggle.setAttribute("aria-expanded", String(open));
  if (open) void readState();
}
function choose(open) {
  localStorage.setItem("ask-open", open ? "yes" : "no");
  setOpen(open);
  (open ? input : toggle).focus();
}
toggle.addEventListener("click", () => choose(panel.hidden));
fold.addEventListener("click", () => choose(false));
panel.addEventListener("keydown", (event) => {
  if (event.key === "Escape") choose(false);
});

function showSpent({ spentUsd, limitUsd }) {
  const reached = limitUsd !== null && spentUsd >= limitUsd;
  const of = limitUsd === null ? ", no limit set" : ` of a ${money(limitUsd)} limit`;
  spent.textContent = `Chat spending in the last 24 hours: ${money(spentUsd)} at list price${of}.`
    + (reached ? " The limit is reached: questions are refused until earlier spending is 24 hours old." : "");
  spent.classList.toggle("bad", reached);
}

async function readState() {
  try {
    const response = await fetch("/api/ask");
    if (response.ok) showSpent(await response.json());
    runs = await readRuns();
    drawExamples();
  } catch {
    spent.textContent = "Chat spending unknown: Conveyor did not answer.";
  }
}

/** The recorded runs, or the last ones read when they cannot be read now. */
const readRuns = () => fetch("/api/runs").then((r) => (r.ok ? r.json() : runs), () => runs);

let drawnExamples = "";
function drawExamples() {
  const run = openRun();
  const stopped = runs.find((r) => r.state === "failed" || r.state === "needs_person");
  const questions = [
    run ? "Why is this run where it is?" : stopped ? `Why did ${stopped.ticket} stop?` : null,
    "What is running now?", "What cost the most?", "How do I approve a plan?",
  ].filter(Boolean);
  about.textContent = run ? `“This run” means ${run}, the run open. Enter sends, Shift+Enter adds a line.` : "Enter sends, Shift+Enter adds a line.";
  // Redrawn only on a change, so that a focused button stays focused.
  if (questions.join("\n") === drawnExamples) return;
  drawnExamples = questions.join("\n");
  examples.replaceChildren(...questions.map((question) => {
    const button = h("button", { type: "button" }, question);
    button.disabled = !!asking;
    button.addEventListener("click", () => void ask(question));
    return button;
  }));
}

function setBusy(busy) {
  const hadFocus = document.activeElement === stop;
  send.disabled = busy;
  fresh.disabled = busy || !session;
  for (const button of examples.children) button.disabled = busy;
  stop.hidden = !busy;
  log.setAttribute("aria-busy", String(busy));
  if (!busy && hadFocus) input.focus();
}

/** Follows the answer down, unless the person has scrolled up to read. */
function keepingPlace(change) {
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  change();
  if (atEnd) log.scrollTop = log.scrollHeight;
}

const note = (entry, text, kind = "muted") => keepingPlace(() => entry.append(h("p", { class: kind }, text)));

async function post(path, body, signal) {
  return fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
}

async function ask(question) {
  if (asking || !question) return;
  const abort = (asking = new AbortController());
  const reads = h("p", { class: "muted ask-reads" });
  const answer = h("div", { class: "ask-answer" });
  const entry = h("div", {}, h("p", { class: "ask-q" }, h("span", { class: "unseen" }, "You asked: "), question), reads, answer);
  log.append(entry);
  log.scrollTop = log.scrollHeight;
  setBusy(true);
  spoken.textContent = "Answering.";
  const read = [];
  let text = "";
  let ended = false;
  const draw = () => keepingPlace(() => answer.replaceChildren(...pieces(text, runs).map((piece) =>
    (piece.href ? h("a", { href: piece.href }, piece.text) : document.createTextNode(piece.text)))));
  try {
    runs = await readRuns();
    const run = openRun();
    const body = { question, ...(run && { run }), ...(session && { session }) };
    let response = await post("/api/ask", body, abort.signal);
    if (response.status === 404 && body.session) {
      session = null;
      note(entry, "The earlier conversation had ended, so this starts a new one.");
      response = await post("/api/ask", { ...body, session: undefined }, abort.signal);
    }
    if (!response.ok) {
      const refused = await response.json().catch(() => ({ error: `Conveyor answered ${response.status}.` }));
      if (refused.spentUsd !== undefined) showSpent(refused);
      throw new Error(refused.error);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const got = events(buffer + value);
      buffer = got.rest;
      for (const event of got.events) {
        if (event.type === "session") {
          session = event.session;
        } else if (event.type === "tool") {
          const what = READS[event.name] ?? event.name;
          if (!read.includes(what)) read.push(what);
          reads.textContent = `Reading ${what}…`;
          spoken.textContent = reads.textContent;
        } else if (event.type === "text") {
          text += event.text;
          draw();
        } else {
          ended = true;
          if (event.type === "error") note(entry, event.message, "bad");
          else if (event.stopped) note(entry, "Stopped.");
          if (event.spentUsd !== undefined) showSpent(event);
          spoken.textContent = event.type === "error" ? event.message : [event.stopped ? "Stopped." : "", text && `Answer: ${text}`].filter(Boolean).join(" ");
        }
      }
    }
    if (!ended) throw new Error("The answer was cut off: the connection to Conveyor ended.");
  } catch (error) {
    const message = abort.signal.aborted ? "Stopped." : error.message;
    note(entry, message, abort.signal.aborted ? "muted" : "bad");
    spoken.textContent = message;
  } finally {
    reads.textContent = read.length ? `Read: ${read.join(", ")}` : "";
    asking = null;
    setBusy(false);
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const question = input.value.trim();
  if (asking || !question) return;
  input.value = "";
  void ask(question);
});
input.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  form.requestSubmit();
});
// Before the conversation has a name, ending the request is what stops it.
stop.addEventListener("click", () => {
  const abort = asking;
  if (!session) return abort?.abort();
  // The server may not have the question under way yet.
  void post("/api/ask/stop", { session }).then((r) => r.json()).then((r) => r.stopped || abort?.abort(), () => abort?.abort());
});
const endConversation = () => {
  if (!session) return;
  void fetch("/api/ask/end", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session }), keepalive: true }).catch(() => {});
  session = null;
};
fresh.addEventListener("click", () => {
  endConversation();
  log.replaceChildren();
  spoken.textContent = "New conversation.";
  setBusy(false);
  input.focus();
});
addEventListener("pagehide", (event) => {
  if (!event.persisted) endConversation();
});
addEventListener("hashchange", drawExamples);

setBusy(false);
// The panel is offered only where the server answers questions.
void fetch("/api/ask").then((response) => {
  if (!response.ok) return;
  toggle.hidden = false;
  const chosen = localStorage.getItem("ask-open");
  setOpen(chosen ? chosen === "yes" : matchMedia("(min-width: 900px)").matches);
}, () => {});
