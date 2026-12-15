# Foundry

An automated software factory. Each ticket becomes a run: a fixed step graph, with every step's input and result written to an append-only journal.

This repository holds the kernel (`packages/kernel`), MCP servers as steps (`packages/mcp-steps`), the command line (`packages/cli`) and a web page of runs (`packages/web`). Running steps in a container, agent steps, Foundry's own MCP server and tracker adapters come later; their interfaces are in `packages/kernel/src/backends.ts` and `executor.ts`.

**The local executor isolates nothing.** It runs `command` and `gate` steps on your machine, with your environment. Loading definitions also runs the TypeScript in `factory/`. Use it only with definitions and repositories you trust.

## Commands

Node 24 or later.

```sh
npm install
npm run check            # type check and tests
npm run test:collector   # needs Docker; run when the trace export changes

npm run foundry -- validate
npm run foundry -- mcp lock
npm run foundry -- run --project <id> --ticket ticket.json
npm run foundry -- run --resume
npm run foundry -- gate list
npm run foundry -- gate answer <run> <step> --choice approve
npm run foundry -- cancel <run>
npm run foundry -- replay <run> --definitions <commit>
npm run foundry -- stats --by workflow,step --compare <commit> <commit>
npm run foundry -- stats --run <run> --by step
npm run foundry -- serve    # web page on http://127.0.0.1:4680/
npm run foundry -- export <workflow>
```

`--factory` names the git repository holding `factory/`. `--help` lists every option.

A ticket file:

```json
{ "id": "GR-1", "title": "Trim spaces from slugs", "body": "...", "labels": [], "priority": 2 }
```

Priority 1 is the most urgent.

## Web page

`foundry serve` lists the runs, draws a run's step graph with its live position, and charts the measures with two definitions commits side by side. It listens on 127.0.0.1 only, opens the journal read-only and loads nothing from outside. Anyone who can reach that port on this computer can read it.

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

## MCP steps

An `mcp` step calls one tool of a registered server with templated arguments. No model takes part.

```ts
// factory/mcp.ts
import { mcpServer } from "@foundry/kernel";

export const tracker = mcpServer("tracker", {
  command: ["node", "tools/tracker-server.js"], // or url: "http://127.0.0.1:3000/mcp"
  version: "1.2.0",                             // what the server must report
  tools: ["triage"],                            // what steps and agents may call
});

// in a workflow
triage: mcpTool("tracker", "triage", { args: { title: "{{ticket.title}}" }, timeout: "30s" }),
// later in its flow
branch("triage.severity", { high: ["urgent"], low: ["later"] })
```

`foundry mcp lock` writes `factory/mcp.lock.json` from the working `factory/mcp.ts`: each server's version, tool names, schema hashes and output schemas. Commit it. `foundry validate` connects to every registered server and fails when its live tools differ from the lock; a run does the same for the servers it names, and each call checks its tool again.

The result of a step is the tool's structured content, checked against its output schema; a tool without one gives `{ text }`.

Servers run on your machine, not in a run's container. A `command` starts in the factory repository and is given only a minimal environment, with no credentials.

## Rules of a run

- Routing reads only finished steps' results.
- A run ends `delivered` (the flow finished), `needs_person` (a loop ran out, or a gate failed or went unanswered), `failed` or `cancelled`.
- The tree is committed to `refs/foundry/steps/<n>` after each step. A retry or resume starts from that commit; ignored files stay.
- `retries` repeat a failed command, or a step that timed out or crashed, after a fixed `backoff`.
- A gate that already failed on the untouched base commit (`record: "baseline"`) is not charged to the run. This compares gate names, not individual test failures.

The journal, artifacts and workspaces live in `<factory>/.foundry` (`--data` or `FOUNDRY_HOME` to move them). Set `OTEL_EXPORTER_OTLP_ENDPOINT` to send one trace per finished run over OTLP/HTTP.
