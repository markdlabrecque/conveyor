// Intent: FOUN-48 piece 1's done-when on the Registry: its commits 3fbc7236 and d1e8b895 (merge request 289) produce
// the support lookup pair, from the Registry's own settings in factory/projects/registry.ts, on real Docker with the
// app and the browser confined (a browser that reached the internet ends the step as not verified, so "verified" shows it did not) and no container left. Skipped where the Registry's
// clone is not on this computer.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPng, loadDefinitions } from "@conveyor/kernel";
import { git } from "../../kernel/test/support.ts";
import { browse, containers } from "./browse-support.ts";

const REPOSITORY = process.env.REGISTRY_REPOSITORY ?? join(homedir(), ".config/infinitary/fleet/Affinity-Client-Registry");
const BASE = "3fbc7236";
const HEAD = "d1e8b895";
const present = existsSync(REPOSITORY) && (() => { try { git(REPOSITORY, "cat-file", "-e", `${HEAD}^{commit}`); return true; } catch { return false; } })();

test("merge request 289's two commits give the support lookup pair", { skip: !present && "the Registry's clone is not here", timeout: 60 * 60_000 }, async () => {
  const { definitions } = await loadDefinitions(fileURLToPath(new URL("../../..", import.meta.url)), { dirty: true });
  const registry = definitions.projects.registry!;
  const { output, artifacts, id } = await browse({
    repository: REPOSITORY, settings: registry.browser!, environment: definitions.environments.registry!, egress: registry.egress,
    pages: [{ address: "/support?q=soylent", name: "support", signIn: true }], minutes: 40,
  }, git(REPOSITORY, "rev-parse", BASE), git(REPOSITORY, "rev-parse", HEAD));
  assert.equal(output.outcome, "verified", JSON.stringify(output));
  const support = output.pictures.filter((p) => p.page === "support");
  assert.deepEqual(support.map((p) => [p.view, p.state]), [["desktop", "changed"], ["phone", "changed"]]);
  for (const picture of support) {
    for (const ref of [picture.before!, picture.after!]) assert.equal(checkPng(await artifacts.readBytes(id, ref.artifact)).ok, true);
    assert.ok(picture.after!.height <= 900);
  }
  assert.deepEqual(containers(id), []);
});
