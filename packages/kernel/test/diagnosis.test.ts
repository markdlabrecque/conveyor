// Intent: CNV-155 - a run that failed or needs a person says what happened and a possible fix, at most 2 lines of each
// and 160 characters a line, worked out from its journal events alone. Every case is a hand-made list of events.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose, diagnosisLines, LINE_MAX, type Diagnosis, type Event } from "@conveyor/kernel";

const RUN = "r-mydiag-0a1b2c";
type Raw = Omit<Event, "runId" | "seq" | "at">;
const ev = (type: Event["type"], payload: Event["payload"] = {}, step: string | null = null): Raw => ({ type, step, attempt: step ? 1 : null, payload });
const step = (name: string, payload: Event["payload"]) => ev("step.finished", { visit: 1, final: true, kind: "agent", ...payload }, name);
const errored = (name: string, error: string, errorClass?: string, kind = "agent") => step(name, { status: "error", output: null, error, kind, ...(errorClass && { errorClass }) });
const end = (state: string, reason: string, more: Event["payload"] = {}) => ev("run.finished", { state, reason, routed: true, ...more });
const stoppedAt = (name: string, reason: string, output: Event["payload"]) => end("needs_person", reason, { stopped: { step: name, output } });
const journal = (...raw: Raw[]): Event[] =>
  [ev("run.manifest", { manifest: { project: "greeter" } }), ...raw].map((e, i) => ({ ...e, runId: RUN, seq: i + 1, at: i + 1 }));

function check(d: Diagnosis | null, what: RegExp, fix: RegExp): void {
  assert.ok(d, "a diagnosis");
  for (const part of [d.what, d.fix]) {
    assert.ok(part.length >= 1 && part.length <= 2, part.join("\n"));
    for (const line of part) assert.ok(line.length <= LINE_MAX && !line.includes("\n"), line);
  }
  assert.match(d.what.join("\n"), what);
  assert.match(d.fix.join("\n"), fix);
}

const TOO_BIG = "too big for one change: about 1391 lines in 25 files, and one change may hold 1000 lines in 30 files. Split off paste.";
const CAUSES: { [cause: string]: [Event[], RegExp, RegExp] } = {
  "agent turn limit": [journal(errored("implement", "the agent reached its limit of 60 turns", "limit"), end("failed", 'step "implement" could not run')),
    /"implement" stopped: the agent used its limit of 60 turns/, new RegExp(`convey retry ${RUN}\`: the agent goes on[^]*limits\\.turns`)],
  "agent minute limit": [journal(errored("implement", "the agent reached its limit of 30 minutes", "limit"), end("failed", 'step "implement" could not run')),
    /limit of 30 minutes/, /limits\.minutes/],
  "step or command timeout": [journal(errored("verify", "timed out after 20m", "limit", "gate"), end("failed", 'step "verify" could not run')),
    /"verify" stopped: it ran longer than its timeout of 20m/, /`timeout`/],
  "failed gates": [journal(stoppedAt("verify", '"verify" still fails after 3 rounds', {
    failures: ["test", "lint"], failingTests: [{ gate: "test", test: "(the gate failed without naming a test)", message: "" }, { gate: "test", test: "slug trims spaces", message: "" }],
  })), /the gates test, lint still fail after 3 rounds of fixes\.\nThe first failing test, in test: slug trims spaces\./, new RegExp(`that test[^]*convey retry ${RUN}`)],
  "blocking review findings": [journal(stoppedAt("review", '"review" still fails and the last fix changed nothing', { blocking: ["Deletes the users table with no migration.", "Second."] })),
    /the review left 2 blocking findings, and the last fix changed nothing\.\nThe first: Deletes the users table/, /Answer the finding[^]*convey retry/],
  "work too big": [journal(step("plan", { status: "failed", error: TOO_BIG }), stoppedAt("plan", `stopped at "plan": ${TOO_BIG}`, { too_big: { files: 25, lines: 1391, why: "x" } })),
    /"plan" found the whole work too big for one change\.\nIt is about 1391 lines in 25 files, and one change may hold 1000 lines in 30 files\./, /Split the ticket[^]*`maxLines`/],
  "missing packages": [journal(stoppedAt("plan", 'stopped at "plan": needs packages the run cannot install: left-pad', { missing_packages: ["left-pad"] })),
    /needs packages no lockfile holds: left-pad/, /dependencies and lockfile/],
  "blocking rule": [journal(stoppedAt("verify", '"verify" still fails after 2 rounds (rule: secret)', {
    failures: ["rule:secret"], rules: { blocked: ["secret"], findings: [{ rule: "secret", mode: "block", path: "src/key.js", reason: "a likely AWS key" }] },
  })), /blocking rule: secret\.\nsrc\/key\.js: a likely AWS key\./, /secret[^]*convey retry/],
  "declined protected file": [journal(ev("gate.answered", { visit: 1, choice: "no" }, "protect"),
    stoppedAt("verify", '"verify" still fails after 2 rounds (rule: protected-path)', { failures: ["rule:protected-path"], rules: { blocked: ["protected-path"], findings: [] } })),
    /answered no to protected files at "protect"/, /leave that file unchanged/],
  "unanswered gate that timed out": [journal(ev("gate.expired", { visit: 1 }, "approve"), step("approve", { kind: "gate", status: "failed", output: { choice: null } }),
    stoppedAt("approve", 'step "approve" failed', { choice: null, comment: "no answer before the timeout" })),
    /The gate "approve" was not answered before its timeout/, /convey retry [^]*convey gate answer/],
  "result that does not match its schema": [journal(errored("plan", "the result does not match its schema: summary is required", "invalid"), end("failed", 'step "plan" could not run')),
    /does not match the schema[^]*The problem: summary is required/, /`out` schema/],
  "refused step": [journal(errored("docs", 'the MCP server "docs" could not be reached', "refused", "mcp"), end("failed", 'step "docs" could not run')),
    /"docs" did not run as defined: the MCP server "docs" could not be reached/, /MCP servers[^]*convey retry/],
  "network error that outlasted retries": [journal(errored("implement", "API Error: 529 Overloaded", "passing"), end("failed", 'step "implement" could not run')),
    /network or service error[^]*529 Overloaded/, /once the service answers/],
  "push refused": [journal(errored("deliver", "git push: remote: Permission to o/r denied (403)", "engine", "deliver"), end("failed", 'step "deliver" could not run')),
    /could not deliver[^]*denied \(403\)/, /forge token[^]*convey retry/],
  "environment setup failed": [journal(ev("stage.finished", { stage: "provision", attempt: 1, status: "error", error: "image conveyor-node:3 is missing", errorClass: "engine" }),
    end("failed", "engine error: image conveyor-node:3 is missing", { errorClass: "engine" })),
    /could not be set up at "provision"\.\nThe error: image conveyor-node:3 is missing/, /convey project check greeter/],
  "changed dependencies": [journal(stoppedAt("implement", "dependencies changed: added left-pad", {})), /`dependencies` setting is `stop`/, /`fetch-only`/],
};

for (const [cause, [events, what, fix]] of Object.entries(CAUSES)) {
  test(`a run stopped by ${cause} says what happened and a fix that fits`, () => check(diagnose(events), what, fix));
}

test("a no at protected files does not colour a later stop that is something else", () => {
  const d = diagnose(journal(ev("gate.answered", { visit: 1, choice: "no" }, "protect"),
    stoppedAt("verify", '"verify" still fails after 2 rounds', { failures: ["test"] })));
  check(d, /gate test still fails/, /convey retry/);
  assert.doesNotMatch(d!.what.join("\n"), /protected/);
});

test("an agent whose sign-in was refused points at the agent's credentials, not the forge", () => {
  const d = diagnose(journal(errored("implement", "API Error: 401 authentication_error invalid token", "engine"), end("failed", 'step "implement" could not run')));
  check(d, /model provider refused the agent's sign-in/, /agent's credentials[^]*convey retry/);
  assert.doesNotMatch(d!.what.join("\n"), /forge/);
});

test("an unknown cause says the step, its first error line without secrets or local paths, and general next steps", () => {
  const error = `the linker broke at /home/pat/work/repo/src/x.js and C:\\Users\\pat\\x with ghp_${"a".repeat(36)}\nmore`;
  const d = diagnose(journal(errored("implement", error, "engine"), end("failed", 'step "implement" could not run')));
  check(d, /^The run stopped at "implement"\.\nThe error: the linker broke at … and … with \[redacted GitHub token\]$/, /`run_events`[^]*convey retry r-mydiag-0a1b2c/);
  check(diagnose(journal(end("needs_person", "the workflow stops here"))), /^The workflow ends the run at this point\.$/, /conveyor:ready/);
});

test("the reason the run names wins over the order, and the order is too big, a rule, gates, then findings", () => {
  const blocking = { blocking: ["One."] };
  check(diagnose(journal(stoppedAt("fix", "dependencies changed: added left-pad", blocking))), /dependencies/, /fetch-only/);
  check(diagnose(journal(stoppedAt("verify", '"verify" still fails after 2 rounds', { failures: ["test"], ...blocking }))), /the gate test still fails/, /that test|those gates/);
  check(diagnose(journal(stoppedAt("verify", '"verify" still fails', { failures: ["test", "rule:secret"], rules: { blocked: ["secret"] } }))), /blocking rule: secret/, /secret/);
  check(diagnose(journal(stoppedAt("plan", "stopped", { too_big: { lines: 9 }, failures: ["test"], ...blocking }))), /too big/, /maxLines/);
});

test("a long line is cut at a word with an ellipsis, and the lines read as a comment or as text", () => {
  const d = diagnose(journal(stoppedAt("review", '"review" still fails after 2 rounds', { blocking: [`${"word ".repeat(60)}end`] })))!;
  assert.ok(d.what[1]!.endsWith("word…") && d.what[1]!.length <= LINE_MAX, d.what[1]);
  assert.deepEqual(diagnosisLines({ what: ["A."], fix: ["B."] }, "bold"), ["**What happened**", "", "- A.", "", "**Possible fix**", "", "- B."]);
  assert.deepEqual(diagnosisLines({ what: ["A."], fix: ["B."] }, "plain"), ["  What happened", "    A.", "  Possible fix", "    B."]);
});

test("delivered, cancelled, waiting and retried runs have none; an old run with no error class still gets one", () => {
  assert.equal(diagnose(journal(end("delivered", "the flow finished"))), null);
  assert.equal(diagnose(journal(end("cancelled", "cancelled on request"))), null);
  assert.equal(diagnose(journal(ev("gate.opened", { visit: 1 }, "approve"))), null);
  assert.equal(diagnose(journal(end("failed", "x"), ev("run.retried", { keep: 0 }))), null);
  check(diagnose(journal(end("failed", "engine error: docker could not start the image"))), /could not be set up\.\nThe error: docker could not start/, /convey project check/);
});
