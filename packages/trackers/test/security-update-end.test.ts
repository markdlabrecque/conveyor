// Intent: CNV-137 - the end-of-run comment of a security update: nothing to update says so with no merge request, and a
// fail at the verdict lists each failing page and each pending item under its headline. Code workflows' comments are
// unchanged. Hand-made events; no engine runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event, RunRow } from "@conveyor/kernel";
import { endText } from "@conveyor/trackers";

const runId = "r-site-0a1b2c";
const events = (...raw: Partial<Event>[]): Event[] =>
  [{ type: "run.manifest", payload: { manifest: { project: "shop", ticket: { id: "SHOP-1", title: "t" } } } }, ...raw]
    .map((e, i) => ({ runId, seq: i + 1, at: i + 1, step: null, attempt: null, payload: {}, ...e }) as Event);
const finished = (step: string, kind: string, status: string, output: object) =>
  ({ type: "step.finished", step, payload: { visit: 1, final: true, kind, status, output } }) as Partial<Event>;

test("a security update with nothing to update says so, and opens no merge request", () => {
  const run = { runId, state: "delivered", workflow: "security-update" } as RunRow;
  const text = endText(run, events(finished("check", "site-check", "succeeded", { installed: true, offered: [], nothing: true }),
    { type: "run.finished", payload: { state: "delivered", reason: null } }), "merge request");
  assert.match(text, /^Nothing to update: WordPress core and plugins are current\. No merge request was opened\.\n/);
  assert.doesNotMatch(text, /Conveyor opened/);
});

test("a delivered code run still names its pull request", () => {
  const run = { runId, state: "delivered", workflow: "careful-development" } as RunRow;
  const text = endText(run, events(finished("deliver", "deliver", "succeeded", { url: "https://forge.test/pr/3", branch: "conveyor/shop-1" }),
    { type: "run.finished", payload: { state: "delivered", reason: null } }));
  assert.match(text, /^Conveyor opened a pull request: https:\/\/forge\.test\/pr\/3\n/);
});

test("a fail at the verdict lists each failing page and each pending item, without secrets", () => {
  const token = `ghp_${"a1B2".repeat(9)}`;
  const verdict = {
    passed: false,
    pages: [{ name: "00-home", reason: "The footer is gone." }, { name: "01-news", reason: `could not be judged: ${token}` }],
    pending: [{ name: "seo", version: "1.0", offered: "1.1", reason: "still offered after the update" }],
  };
  const run = { runId, state: "needs_person", workflow: "security-update" } as RunRow;
  const text = endText(run, events(finished("verdict", "site-verdict", "failed", verdict),
    { type: "run.finished", payload: { state: "needs_person", reason: 'stopped at "verdict": the update did not pass', stopped: { step: "verdict", output: verdict } } }));
  const people = text.split("<details>")[0]!;
  assert.match(people, /^Conveyor stopped and needs a person\. Nothing was delivered\.\n\n- 00-home: The footer is gone\.\n- 01-news: could not be judged: \[redacted[^\]]*\]\n- seo: 1\.0 → 1\.1, still offered after the update\n/);
  assert.doesNotMatch(text, /ghp_/);
});

// CNV-140 - a Drupal site's check names Drupal's parts.
test("a Drupal security update with nothing to update names Drupal core, modules and themes", () => {
  const run = { runId, state: "delivered", workflow: "security-update" } as RunRow;
  const text = endText(run, events(finished("check", "site-check", "succeeded", { installed: true, offered: [], nothing: true, cms: "drupal" }),
    { type: "run.finished", payload: { state: "delivered", reason: null } }), "merge request");
  assert.match(text, /^Nothing to update: Drupal core, modules and themes are current\. No merge request was opened\.\n/);
});
