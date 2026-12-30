// Intent: CNV-129. A `Repo:` line written by hand in any of its usual forms names the same site repository, only on
// the configured GitLab server; a ticket of a shared ticket repository goes to the one project its lines name, and is
// refused when it has no line, a line naming no project, or lines naming two.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project } from "@conveyor/kernel";
import { repoLines, repoPathOf, routeTicket } from "@conveyor/trackers";

const SERVER = "https://git.example.com";
const path = (line: string) => repoLines(line).map((value) => repoPathOf(value, SERVER));

test("each accepted form of the Repo line names the same repository", () => {
  const forms = [
    "Repo: https://git.example.com/sites/alpha",
    "Repo: https://git.example.com/sites/alpha.git",
    "Repo: https://git.example.com/sites/alpha/",
    "Repo: https://git.example.com/sites/alpha/-/tree/main",
    "Repo: git@git.example.com:sites/alpha.git",
    "Repo: ssh://git@git.example.com:2222/sites/alpha.git",
    "Repo: [the site](https://git.example.com/sites/alpha)",
    "Repo: <https://git.example.com/sites/alpha>",
    "**Repo:** https://git.example.com/sites/alpha",
    "**Repo**: https://git.example.com/sites/alpha",
    "repository: https://git.example.com/sites/alpha",
    "REPO: https://git.example.com/Sites/Alpha.git",
    "- Repository: https://git.example.com/sites/alpha",
  ];
  for (const form of forms) assert.deepEqual(path(`Fix the menu.\n\n${form}\nThanks.`), ["sites/alpha"], form);
});

test("only the configured server matches, and other lines are not Repo lines", () => {
  assert.deepEqual(path("Repo: https://gitlab.com/sites/alpha"), [null]);
  assert.deepEqual(path("Repo: git@github.com:sites/alpha.git"), [null]);
  assert.deepEqual(path("Repo: sites/alpha"), [null]);
  assert.deepEqual(repoLines("Report: https://git.example.com/sites/alpha\nThe repo: is down\nRepo:"), []);
});

const site = (id: string, repository: string, ticketRepository = "team/retainers"): Project =>
  ({ type: "project", id, repo: ".", environment: "e", gates: [], workflow: "w", tracker: { kind: "gitlab", repository, ticketRepository } }) as Project;
const alpha = site("alpha", "sites/alpha");
const beta = site("beta", "sites/beta");
const elsewhere = site("gamma", "sites/gamma", "team/other");
const all = [alpha, beta, elsewhere];

test("a ticket goes to the project its line names, whichever sharing project polls it", () => {
  for (const polling of [alpha, beta]) {
    const route = routeTicket("Repo: https://git.example.com/sites/beta.git", polling, all, SERVER);
    assert.equal("to" in route && route.to.id, "beta");
  }
  const twice = routeTicket("Repo: https://git.example.com/sites/beta\n**Repository**: git@git.example.com:sites/beta.git", alpha, all, SERVER);
  assert.equal("to" in twice && twice.to.id, "beta", "two lines naming one project are one project");
});

test("no line, a line naming no sharing project, and lines naming two projects are refused", () => {
  assert.deepEqual(routeTicket("Fix the menu.", alpha, all, SERVER), { refuse: "none", lines: [] });
  assert.deepEqual(routeTicket("Repo: https://git.example.com/sites/zeta", alpha, all, SERVER), { refuse: "unknown", lines: ["https://git.example.com/sites/zeta"] });
  // A project taking tickets from another ticket repository is not one of these.
  assert.equal((routeTicket("Repo: https://git.example.com/sites/gamma", alpha, all, SERVER) as { refuse: string }).refuse, "unknown");
  assert.equal((routeTicket("Repo: https://git.example.com/sites/alpha\nRepo: https://git.example.com/sites/beta", alpha, all, SERVER) as { refuse: string }).refuse, "several");
});
