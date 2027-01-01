// Intent: FOUN-107 - a pull or merge request is titled in the form the ticket asks for, else in the form its project
// uses, else as the ticket is. Pull requests had to be renamed by hand when their issues asked for "fix: ", or when an
// issue was a defect in a project that titles its changes by type. The projects are made up, in fixtures/tracking.ts.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { changeTitle } from "@conveyor/trackers";
import { played } from "./harness.ts";
import { NUMBERED, PLAIN, TYPED, titled } from "./fixtures/tracking.ts";

before(() => void delete process.env.NODE_TEST_CONTEXT);

const typed = titled("typed", TYPED);
const numbered = titled("numbered", NUMBERED);
const plain = titled("plain", PLAIN);

const RULES = `### Rules for every ticket
- Read \`docs/DESIGN.md\` and \`AGENTS.md\` first; their rules are requirements.
- Keep the change under 1,500 lines; aim for 800. This one should be far smaller.
- Title the pull request \`fix: \` and a short summary.

### Gates`;
const issue40 = { id: "GH-40", title: "Keep showing refresh results after one store error", body: `Keep printing every server's result when saving one server's facts fails.\n\n${RULES}`, comments: [], labels: ["conveyor:no-plan-review"] };
const asks = (line: string) => ({ ...issue40, body: `Keep printing every server's result.\n\n${line}\n` });

for (const kind of ["github", "gitlab"] as const) {
  test(`on ${kind}, the request and its commit carry the form the issue asks for, before the project's own`, async () => {
    const t = await played(kind, {}, ["alice"], undefined, 'tracking: { title: { pattern: "{type}: #{number} {subject}", types: {}, fallback: "chore" } },');
    const body = `slug() should trim.\r\n\r\n${RULES.replaceAll("\n", "\r\n")}`;
    Object.assign(t.issue, kind === "github" ? { body } : { description: body });
    const run = t.start();
    await run.tick();
    t.say("alice", `/convey approve ${t.plan()}`);
    await run.tick();
    assert.equal((t.hosted.merges ?? t.hosted.pulls)[0].title, "fix: slugs keep extra spaces as dashes");
    assert.equal(t.hosted.git("log", "-1", "--format=%s", t.branch).trim(), "fix: slugs keep extra spaces as dashes");
  });
}

test("a ticket that asks for a form gets it, whatever its project does", () => {
  for (const project of [typed, plain, numbered]) {
    assert.equal(changeTitle(project, issue40), "fix: keep showing refresh results after one store error", project.id);
  }
});

test("the ways a ticket says it", () => {
  const kept = "keep showing refresh results after one store error";
  for (const [line, title] of [
    ["Keep it small. Title the PR \"fix(refresh): \" and a summary.", `fix(refresh): ${kept}`],
    ["**Pull request title**: `fix: <summary>`", `fix: ${kept}`],
    ["The merge request title must start with `fix:`", `fix: ${kept}`],
    ["- Pull request title: `fix: print every result and its description`", "fix: print every result and its description"],
    ["Title the pull request `[Refresh] ` and a short summary.", "[Refresh] Keep showing refresh results after one store error"],
  ] as const) assert.equal(changeTitle(plain, asks(line)), title, line);
  // A later comment corrects the body.
  assert.equal(changeTitle(plain, { ...issue40, comments: ["Title the pull request `feat: ` and a short summary."] }), `feat: ${kept}`);
});

test("a line that gives no one form changes no title", () => {
  for (const line of [
    "The pull request title `fix: ` is missing on three of them.",
    "Do not title the pull request `fix: `.",
    "Title the pull request `fix: ` or `feat: `.",
    "Title the pull request `type: summary`.",
    "```\nTitle the pull request `fix: ` and a short summary.\n```",
    "<!-- For defects:\nTitle the pull request `fix: ` and a short summary.\n-->",
  ]) assert.equal(changeTitle(plain, asks(line)), "Keep showing refresh results after one store error", line);
});

test("an issue that asks for nothing, in a project that titles by type, is titled by type, from its label", () => {
  const issue22 = { id: "GH-22", title: "Honour recorded key types and revoked keys in known_hosts", body: "Connect when `known_hosts` holds only one of a server's key types, and refuse revoked keys.", labels: ["bug"] };
  assert.equal(changeTitle(typed, issue22), "fix: honour recorded key types and revoked keys in known_hosts");
  assert.equal(changeTitle(typed, { id: "GH-11", title: "Collect WordPress core and plugin facts", labels: [] }), "feat: collect WordPress core and plugin facts");
  // A type in the issue's own title stays, and a name keeps its capital.
  assert.equal(changeTitle(typed, { id: "GH-24", title: "fix(testkit): give each MariaDB its own temporary folder", labels: [] }), "fix(testkit): give each MariaDB its own temporary folder");
  assert.equal(changeTitle(typed, { id: "GH-12", title: "Drupal core and module facts", body: "Collect Drupal core and module facts.", labels: [] }), "feat: Drupal core and module facts");
});

test("a project without a title rule keeps the ticket's own title", () => {
  assert.equal(changeTitle(plain, { id: "GH-87", title: "Show the right day on dates", body: "Dates show the day before.", labels: ["bug"] }), "Show the right day on dates");
});
