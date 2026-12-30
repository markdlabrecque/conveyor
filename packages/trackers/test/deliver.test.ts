// Intent: FOUN-13 piece 2. The change request tells a person what the gates could
// not settle: an old failure judged by name alone, an unstable gate, removed and
// newly skipped tests. Test names come from a report the run wrote.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changeText } from "../src/deliver.ts";

test("the change request names unchecked, unstable, removed and skipped, and keeps report text out of markup", () => {
  const text = changeText("r-1", { id: "T-1" }, {
    inputs: { plan: { summary: "Fix it." }, implement: { summary: "Fixed." } },
    checks: {
      baseline: { results: [{ name: "legacy", exitCode: 1 }], preexisting: [] },
      verify: {
        results: [{ name: "legacy", exitCode: 1 }, { name: "unit", exitCode: 0 }], preexisting: ["legacy"], unchecked: ["legacy"],
        unstable: [{ gate: "unit", tests: ["a > b"] }], removed: [{ gate: "unit", test: "gone @someone `x`" }],
        newlySkipped: [{ gate: "unit", test: "slow" }], preexistingTests: [],
      },
    },
  } as never);
  const [people, agents] = text.split("<details>");
  assert.match(people!, /- Already failing before this change: legacy/);
  assert.match(people!, /no test report, so a new failure in legacy cannot be told from the old one/);
  assert.match(people!, /- Unstable: unit failed once and then differed on a second run/);
  assert.match(people!, /- Tests removed since the base commit: 1/);
  assert.match(people!, /- Tests newly skipped: 1/);
  assert.match(agents!, /- `unit: gone @someone 'x'`/);
});

// Intent: "the pull or merge request says plainly which data is made up and still needs a real capture". A Fleet ticket
// asked for checks on saved real answers; the change held hand-written ones, said only in a note folded under "For agents".
// The ticket, the files and the words are that change's own.
test("the change request names made-up data in the open, and how to capture the real data for agents", () => {
  const dir = "crates/fleet/tests/captures/wordpress-api";
  const text = changeText("r-mxritx1g-545d4b", { id: "GH-16" }, {
    inputs: {
      plan: { summary: "Add a `fleet updates [host]` command." },
      implement: {
        summary: "I added `fleet updates [host]`.",
        made_up: [
          { file: `${dir}/plugin-akismet.json`, stands_for: "an answer", capture: "Ask for it." },
          { file: `${dir}/version-check.json`, stands_for: "WordPress.org's list of\ncore releases", capture: "GET https://api.wordpress.org/core/version-check/1.7/" },
        ],
      },
      fix: null,
      review: {
        blocking: [], notes: [],
        made_up: [{ file: `${dir}/plugin-akismet.json`, stands_for: "WordPress.org's answer about Akismet", capture: "GET https://api.wordpress.org/plugins/info/1.2/" }],
      },
      rework: null,
    },
    checks: {},
  } as never);
  const [people, agents] = text.split("<details>");
  // A file two steps name is told once, in the later step's words.
  assert.ok(people!.includes([
    "**Made-up data, not real: a real capture is still needed**", "",
    `- \`${dir}/plugin-akismet.json\` stands in for WordPress.org's answer about Akismet`,
    `- \`${dir}/version-check.json\` stands in for WordPress.org's list of core releases`, "",
  ].join("\n")), people);
  assert.ok(agents!.includes(`- \`${dir}/version-check.json\`: GET https://api.wordpress.org/core/version-check/1.7/`), agents);
});

test("a change request with no made-up data says nothing about it", () => {
  const text = changeText("r-1", { id: "T-1" }, { inputs: { plan: {}, implement: { summary: "Fixed.", made_up: [] }, review: { made_up: [] } }, checks: {} } as never);
  assert.doesNotMatch(text, /made-up|capture/i);
});

// Intent: GH-1. The description writes a GitLab project's ticket as #n, which GitLab links, whatever its prefix.
test("the change request of a GitLab project names its ticket #n", () => {
  const input = { inputs: { plan: {}, implement: { summary: "Fixed.", made_up: [] }, review: { made_up: [] } }, checks: {} } as never;
  const gitlab = { tracker: { kind: "gitlab", repository: "group/registry" } };
  assert.match(changeText("r-1", { id: "RGS-211" }, input, undefined, undefined, gitlab), /- Ticket: #211\n/);
  assert.match(changeText("r-1", { id: "FLT-7" }, input, undefined, undefined, { tracker: { kind: "github", repository: "o/f" } }), /- Ticket: FLT-7\n/);
});

// Intent: CNV-129. A ticket kept in a shared ticket repository is named in full, so the code repository never links its own #n.
test("the change request of a GitLab project with a ticket repository names its ticket group/name#n", () => {
  const input = { inputs: { plan: {}, implement: { summary: "Fixed.", made_up: [] }, review: { made_up: [] } }, checks: {} } as never;
  const shared = { tracker: { kind: "gitlab", repository: "sites/alpha", ticketRepository: "team/retainers" } };
  assert.match(changeText("r-1", { id: "WPA-12" }, input, undefined, undefined, shared), /- Ticket: team\/retainers#12\n/);
});
