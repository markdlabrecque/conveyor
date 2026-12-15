# Foundry

An automated software factory. Each ticket becomes a run: a fixed step graph, with every step's input and result written to an append-only journal.

This repository holds the kernel (`packages/kernel`) and the command line (`packages/cli`). Running steps in a container, agent steps, MCP and tracker adapters come later; their interfaces are in `packages/kernel/src/backends.ts` and `executor.ts`.

**The local executor isolates nothing.** It runs `command` and `gate` steps on your machine, with your environment. Loading definitions also runs the TypeScript in `factory/`. Use it only with definitions and repositories you trust.

## Commands

Node 24 or later.

```sh
npm install
npm run check            # type check and tests
npm run test:collector   # needs Docker; run when the trace export changes

npm run foundry -- validate
npm run foundry -- run --project <id> --ticket ticket.json
npm run foundry -- run --resume
npm run foundry -- gate list
npm run foundry -- gate answer <run> <step> --choice approve
npm run foundry -- cancel <run>
npm run foundry -- replay <run> --definitions <commit>
npm run foundry -- stats --by workflow,step --compare <commit> <commit>
npm run foundry -- export <workflow>
```

`--factory` names the git repository holding `factory/`. `--help` lists every option.

A ticket file:

```json
{ "id": "GR-1", "title": "Trim spaces from slugs", "body": "...", "labels": [], "priority": 2 }
```

Priority 1 is the most urgent.

## Definitions

```
factory/workflows      one graph per file
factory/agents         agent definitions and their prompt files
factory/projects       one file per target repository
factory/environments   images and limits
factory/mcp.ts         MCP servers, with mcp.lock.json beside it
```

A run loads `factory/` from a commit. `--dirty` uses the working files and marks the run unpinned. Factory files may import `@foundry/kernel`, Node's own modules and each other.

`packages/kernel/test/fixtures/factory` is a working example with two projects and three workflows.

```ts
import { command, gate, loop, projectGates, workflow } from "@foundry/kernel";

export default workflow("fix-and-test", {
  steps: {
    setup: command("npm ci", { timeout: "10m" }),
    baseline: gate(projectGates, { record: "baseline", timeout: "10m" }),
    implement: command("./scripts/apply.sh", { timeout: "5m" }),
    verify: gate(projectGates, { timeout: "10m" }),
    repair: command("./scripts/repair.sh", { timeout: "5m" }),
  },
  flow: ["setup", "baseline", "implement", loop("verify", { onFail: "repair", max: 2 })],
});
```

## Rules of a run

- Routing reads only finished steps' results.
- A run ends `delivered` (the flow finished), `needs_person` (a loop ran out, or a gate failed or went unanswered), `failed` or `cancelled`.
- The tree is committed to `refs/foundry/steps/<n>` after each step. A retry or resume starts from that commit; ignored files stay.
- `retries` repeat a failed command, or a step that timed out or crashed, after a fixed `backoff`.
- A gate that already failed on the untouched base commit (`record: "baseline"`) is not charged to the run. This compares gate names, not individual test failures.

The journal, artifacts and workspaces live in `<factory>/.foundry` (`--data` or `FOUNDRY_HOME` to move them). Set `OTEL_EXPORTER_OTLP_ENDPOINT` to send one trace per finished run over OTLP/HTTP.
