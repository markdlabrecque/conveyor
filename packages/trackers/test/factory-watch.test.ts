// Intent: CNV-176 - "Project changes apply without a restart": an intake polling with a plain folder's last good
// definitions polls a project added later, also when none was watched at start; keeps polling it while a file is
// broken; and stops polling a removed project, which drops out of health.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Engine, LastGood, Scheduler, SqliteJournal, type PollHealth, type TicketSource } from "@conveyor/kernel";
import { Intake, type Tracker } from "@conveyor/trackers";
import { sandbox } from "../../kernel/test/support.ts";

const FIXTURE = fileURLToPath(new URL("../../kernel/test/fixtures/factory", import.meta.url));
const PROJECT = `import { project } from "@conveyor/kernel";
export default project("watched", { repo: "../greeter", environment: "node-24", gates: [{ name: "test", run: "true" }], workflow: "fix-and-test", tracker: { kind: "github", repository: "acme/watched" } });
`;

test("a project added to the folder is polled without a restart, kept while a file is broken, and dropped when removed", async (t) => {
  const box = sandbox();
  const plain = join(box.base, "plain");
  cpSync(FIXTURE, plain, { recursive: true });
  rmSync(join(plain, "projects"), { recursive: true });
  mkdirSync(join(plain, "projects"));
  const store = new SqliteJournal(join(box.data, "journal.sqlite"));
  t.after(() => store.close());
  const engine = new Engine({ store, dataDir: box.data });
  const factory = new LastGood({ root: plain, dataDir: box.data });
  const polled = new Map<string, number>();
  const source = (project: string): TicketSource => ({
    listReady: async () => (polled.set(project, (polled.get(project) ?? 0) + 1), []),
    get: async () => null, comment: async () => {}, setLabels: async () => {},
  });
  const reported: PollHealth[][] = [];
  const intake = new Intake({
    engine, scheduler: new Scheduler(engine), root: plain, definitions: () => factory.current(),
    tracker: (project) => (project.tracker ? { source: source(project.id), forge: {} as Tracker["forge"], label: "conveyor:ready" } : null),
    owns: () => true,
    onHealth: (health) => void reported.push(health.map((h) => ({ ...h }))),
  });

  await intake.tick();
  assert.equal(polled.size, 0);
  assert.deepEqual(reported.at(-1), [], "health is reported even when no project is watched");

  writeFileSync(join(plain, "projects/watched.ts"), PROJECT);
  await intake.tick();
  assert.ok(polled.get("watched")! > 0, "the added project is polled");
  assert.deepEqual(reported.at(-1)!.map((h) => h.project), ["watched"]);

  writeFileSync(join(plain, "projects/broken.ts"), "export default {{ broken");
  const before = polled.get("watched")!;
  await intake.tick();
  assert.ok(polled.get("watched")! > before, "a broken file leaves the project polled");
  assert.match(factory.problem()!.errors.join("\n"), /broken\.ts/);

  rmSync(join(plain, "projects/broken.ts"));
  rmSync(join(plain, "projects/watched.ts"));
  const last = polled.get("watched")!;
  await intake.tick();
  assert.equal(factory.problem(), null);
  assert.equal(polled.get("watched"), last, "a removed project is no longer polled");
  assert.deepEqual(intake.health(), []);
  assert.deepEqual(reported.at(-1), [], "health no longer carries the removed project");
});
