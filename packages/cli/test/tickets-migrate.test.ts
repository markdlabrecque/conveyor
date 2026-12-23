// Intent: GH-5 - `convey tickets migrate` is a dry run unless --apply, backs up the journal
// before changing it, can be run twice, is undone by --rollback --apply, and refuses to run
// while another process holds the factory's lock.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { acquire, lockPath, SqliteJournal } from "@conveyor/kernel";
import { sandbox } from "../../kernel/test/support.ts";

test("tickets migrate renames a GH-n run to its project's prefix, with a backup and a way back", async () => {
  const box = sandbox();
  const made = box.cli(["run", "--project", "handbook", "--ticket", box.ticket("GH-9")]);
  const runId = /^(r-\S+)\s+\S+\s+\S+\s+waiting/m.exec(made.out)?.[1];
  assert.ok(runId, made.out + made.err);
  const backups = join(box.data, "backups");
  const row = async () => {
    const store = new SqliteJournal(join(box.data, "journal.sqlite"), Date.now, { readOnly: true });
    try {
      const run = (await store.run(runId))!;
      return [run.ticket, run.legacyTicket ?? null];
    } finally {
      await store.close();
    }
  };
  const migrate = (...args: string[]) => {
    const result = box.cli(["tickets", "migrate", ...args]);
    assert.equal(result.code, 0, result.err);
    return result.out;
  };

  assert.match(migrate(), /^handbook: 1 run GH-n -> HND-n\ndry run: 1 run would be renamed/);
  assert.equal(existsSync(backups), false);
  assert.deepEqual(await row(), ["GH-9", null]);

  assert.match(migrate("--apply"), /journal backed up: .*\n1 run renamed/);
  assert.equal(readdirSync(backups).filter((f) => f.startsWith("journal-before-ticket-migration-")).length, 1);
  assert.deepEqual(await row(), ["HND-9", "GH-9"]);
  for (const args of [["gate", "list"], ["stats"]]) {
    const result = box.cli(args);
    assert.equal(result.code, 0, result.err);
    if (args[0] === "gate") assert.match(result.out, new RegExp(runId));
  }

  assert.match(migrate("--apply"), /handbook: 0 runs to change, 1 run already done[^]*\n0 runs renamed/);
  assert.deepEqual(await row(), ["HND-9", "GH-9"]);

  assert.match(migrate("--rollback", "--apply"), /handbook: 1 run HND-n -> their old ids[^]*\n1 run got their old ids back/);
  assert.deepEqual(await row(), ["GH-9", null]);
  assert.ok(readdirSync(backups).some((f) => f.startsWith("journal-before-ticket-rollback-")));

  const release = acquire(lockPath(box.factory), box.factory, box.data);
  try {
    const held = box.cli(["tickets", "migrate", "--apply"]);
    assert.equal(held.code, 1);
    assert.match(held.err, /another conveyor process is already serving this factory[^]*Stop it first/);
  } finally {
    release();
  }
  assert.deepEqual(await row(), ["GH-9", null]);
});
