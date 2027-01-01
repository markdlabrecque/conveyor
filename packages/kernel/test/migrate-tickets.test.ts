// Intent: GH-5 - past GH-n / GL-n ticket ids get each run's project prefix, by the run's
// project and not the old prefix; a removed project's runs stay as they are; a dry run
// changes nothing; applying twice and rolling back twice are both safe; nothing recorded
// before is rewritten.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { migrateTickets, SqliteJournal, ticketMatches } from "@conveyor/kernel";
import { scratch } from "./scratch.ts";

const PROJECTS = {
  shipyard: { id: "shipyard" },
  "client-ledger": { id: "client-ledger" },
  "field-tools": { id: "field-tools" },
};

async function journal() {
  const store = new SqliteJournal(join(scratch("migrate"), "journal.sqlite"));
  const runs: [string, string, string][] = [
    ["r-1", "shipyard", "GH-3"], ["r-2", "client-ledger", "GL-4"], ["r-3", "field-tools", "GH-3"],
    ["r-4", "retired", "GH-7"], ["r-5", "shipyard", "SHP-8"],
  ];
  for (const [runId, project, ticket] of runs) {
    await store.append(runId, {
      type: "run.manifest",
      payload: { manifest: { project, workflow: "change", definitions: { commit: "abc" }, ticket: { id: ticket, priority: 3 } } },
    });
    await store.append(runId, { type: "run.finished", payload: { state: "delivered", reason: null } });
  }
  return store;
}
const tickets = async (store: SqliteJournal) => Object.fromEntries((await store.runs()).map((r) => [r.runId, [r.ticket, r.legacyTicket ?? null]]));

test("migrating renames by each run's project, keeps the old id, and can be undone", async () => {
  const store = await journal();
  const before = await tickets(store);

  const dry = await migrateTickets(store, PROJECTS);
  assert.deepEqual(await tickets(store), before);
  assert.deepEqual(dry.changes.map((c) => [c.runId, c.to]), [["r-1", "SHP-3"], ["r-2", "CL-4"], ["r-3", "FT-3"]]);
  assert.deepEqual(dry.lines, [
    "shipyard: 1 run GH-n -> SHP-n, 1 run already done",
    "client-ledger: 1 run GL-n -> CL-n",
    "field-tools: 1 run GH-n -> FT-n",
    "retired: 1 run left as they are, project no longer exists",
  ]);

  await migrateTickets(store, PROJECTS, { apply: true });
  const migrated = {
    "r-1": ["SHP-3", "GH-3"], "r-2": ["CL-4", "GL-4"], "r-3": ["FT-3", "GH-3"], "r-4": ["GH-7", null], "r-5": ["SHP-8", null],
  };
  assert.deepEqual(await tickets(store), migrated);
  assert.equal((await migrateTickets(store, PROJECTS, { apply: true })).changes.length, 0);
  await store.rebuild();
  assert.deepEqual(await tickets(store), migrated);

  const run = (await store.run("r-1"))!;
  assert.ok(ticketMatches(run, "gh-3") && ticketMatches(run, "SHP-3") && !ticketMatches(run, "GH-4"));
  const events = await store.events("r-1");
  assert.equal(events[0]!.payload.manifest.ticket.id, "GH-3");
  assert.deepEqual(events.at(-1)!.payload, { ticket: "SHP-3", legacy: "GH-3" });

  const back = await migrateTickets(store, PROJECTS, { apply: true, rollback: true });
  assert.equal(back.changes.length, 3);
  assert.deepEqual(await tickets(store), before);
  assert.equal((await migrateTickets(store, PROJECTS, { apply: true, rollback: true })).changes.length, 0);
  await store.rebuild();
  assert.deepEqual(await tickets(store), before);
  for (const { runId } of await store.runs()) assert.equal((await store.events(runId))[0]!.type, "run.manifest");
  await store.close();
});
