// Intent: FOUN-93, the ask-box part of FOUN-88's approved plan - "Stream the
// answer" and "link named runs to their pages", with no outside links.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The page's own script, served as it is.
import { events, pieces } from "../page/answer.js";

test("a stream cut anywhere gives its whole lines and keeps the rest", () => {
  const first = events('{"type":"session","session":"a1"}\n{"type":"te');
  assert.deepEqual(first, { events: [{ type: "session", session: "a1" }], rest: '{"type":"te' });
  assert.deepEqual(events(`${first.rest}xt","text":"GH-84"}\n`), { events: [{ type: "text", text: "GH-84" }], rest: "" });
});

// GH-85 was retried, so its newer run comes first, as /api/runs lists them.
const RUNS = [
  { runId: "r-mxr4f1eu-11770e", ticket: "GH-85", project: "seymour" },
  { runId: "r-mxr23a48-1c6e5b", ticket: "GH-85", project: "seymour" },
  { runId: "r-mxr4m9us-5259ab", ticket: "GH-84", project: "seymour" },
  { runId: "r-mxovahwf-290a63", ticket: "GH-46", project: "seymour" },
  { runId: "r-mxow8e7l-62ddea", ticket: "GH-46", project: "registry" },
];

test("a named run or ticket links to the run's own page, a ticket to its newest run", () => {
  assert.deepEqual(pieces("GH-85's run r-mxr4m9us-5259ab stopped.", RUNS), [
    { text: "GH-85", href: "#/runs/r-mxr4f1eu-11770e" },
    { text: "'s run " },
    { text: "r-mxr4m9us-5259ab", href: "#/runs/r-mxr4m9us-5259ab" },
    { text: " stopped." },
  ]);
});

test("nothing else becomes a link: no address, markup, unknown run or ticket two projects share", () => {
  const text = 'See <a href="https://evil.example/x">GH-99</a>, ![p](http://evil.example/p.png) and GH-46.';
  assert.deepEqual(pieces(text, RUNS), [{ text }]);
});
