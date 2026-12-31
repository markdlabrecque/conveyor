// Intent: GH-1. The Now page finds a ticket's forge from its project's tracker, so an id with the project's own prefix
// (FLT-12) links to its issue; a run whose project files were cleaned keeps only an old GH-n or GL-n id's forge.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project } from "@conveyor/kernel";
import { issueLink, tracked } from "../src/now.ts";

const project = (id: string, tracker: Project["tracker"]) => ({ type: "project", id, repo: ".", tracker, environment: "e", gates: [], workflow: "w" }) as Project;
const fleet = project("fleet", { kind: "github", repository: "octo/fleet" });
const registry = project("registry", { kind: "gitlab", repository: "group/registry" });

test("a github project's ticket links to its issue", () => {
  const source = tracked("FLT-12", fleet);
  assert.deepEqual(source, { forge: "github", number: "12", repository: "octo/fleet" });
  assert.equal(issueLink(source, "https://gitlab.example"), "https://github.com/octo/fleet/issues/12");
  assert.equal(tracked("GH-12", fleet)?.number, "12", "an old id of the project still links");
});

test("a gitlab project's ticket is gitlab's", () => {
  const source = tracked("RGS-5", registry);
  assert.equal(source?.forge, "gitlab");
  assert.equal(issueLink(source, "https://gitlab.example/"), "https://gitlab.example/group/registry/-/issues/5");
});

// Intent: CNV-129. A site project's ticket is an issue of its shared ticket repository.
test("a gitlab project with a ticket repository links to that repository's issue", () => {
  const site = project("site", { kind: "gitlab", repository: "sites/alpha", ticketRepository: "team/retainers" });
  assert.equal(issueLink(tracked("ST-5", site), "https://gitlab.example"), "https://gitlab.example/team/retainers/-/issues/5");
});

test("without its project only an old id gives a forge, and a local tracker gives none", () => {
  assert.deepEqual(tracked("GH-9", null), { forge: "github", number: "9", repository: null });
  assert.equal(tracked("GL-9", null)?.forge, "gitlab");
  assert.equal(tracked("FLT-12", null), null);
  assert.equal(tracked("SMP-12", project("sample", { kind: "local", repository: "sample.git" })), null);
  assert.equal(tracked("SYM-12", fleet), null, "another project's prefix is not this one's");
});
