# Workflows in YAML

YAML is the default form of a workflow, and TypeScript also loads. YAML is data only: no code runs when it loads. Each document is
built through the same helpers as the TypeScript (`workflow`, `agent`, `gate`, `extend`, `withBrowser`, …), so it
becomes the same plain data, with the same defaults, and goes through the same checks.
The shipped workflows in `factory/workflows/` are examples.

## Files

- Shared workflows go in `factory/workflows/*.yaml` or `*.yml`; a project's own in `factory/workflows/<project id>/`.
  YAML anywhere else under `factory/` is ignored.
- The same rules as for TypeScript apply: files are read from the commit's git blobs, links and submodules are refused,
  every file is under `factory/`, an id defined twice with different content is an error, and a project's own workflow
  may not take a shared id.
- One file may hold several workflows, one per document, separated by `---`.
- YAML is read with the YAML 1.2 core schema: no custom tags, no `<<` merge keys, and a key may not repeat. Anchors
  (`&name`) and aliases (`*name`) work within one document.
- YAML workflows load after the TypeScript ones, so they may extend either.

Mind the types: `on`, `yes` and `no` are strings, `true`/`false` are booleans and `10` is a number. A value of the wrong
type is not changed; `convey validate` reports it. Quote strings that hold `{{…}}`, `: ` or `#`.

## Copied into a project

`convey project setup <id> --repo <path>` copies three defaults, `ticket-to-merge-request.yaml`,
`careful-development.yaml` and `quick-merge-request.yaml` from `factory/workflows/`, into
`factory/workflows/<id>/`. They are copied as YAML, not TypeScript. It also writes `factory/projects/<id>.ts`, which names
all three copies, with the standard copy as the default, the careful copy used for the `conveyor:careful` label and the
quick copy for the `conveyor:quick` label. The standard copy is careful-development with two changes: its `approve` has
`auto: unprotected`, and its plan asks a question again while one is open (the `refine` loop below). The careful copy
always waits for a person at `approve`.

- Each copy's `id` gets the project id in front (`shop-ticket-to-merge-request`). A project's own workflow may not
  take a shared id, and the shared defaults are still loaded.
- The project owns its copies: edit them freely. Setup never overwrites a file. Run again, it lists the files it kept
  and writes only the ones missing.
- Keep the ids `plan`, `refine`, `replan`, `approve`, `clarify`, `protect` and `protectCheck`: Conveyor finds those
  steps by id, a human step with any other id is rejected for now, and `convey validate` reports a renamed one.
- The browser and revise variants are not copied and stay Conveyor's shared ones. Revise runs pick fixed workflow ids,
  so a renamed copy would never run, and the browser variant needs `browser` settings that setup cannot fill in.

## A workflow

```yaml
id: fix-and-check            # the slug; projects name it in `workflow`, `workflows` and `labels`
title: Fix and check         # the human-readable name
type: workflow               # optional
steps: { … }                 # step id → step
flow: [ … ]                  # flow nodes
vendor: { result: update, risk: risk }   # optional: delivers vendor updates
```

A document has either `steps` and `flow`, or `extends` (below), never both. Any other key is an error.

`vendor` is for a site update delivered as vendor files, and only a shared workflow in `factory/workflows/` may hold it; a variant keeps it. `result` names a `site-update` step and `risk` the step whose output is the risk report, `{ items: [{ name, risk: low | medium | high, reason }] }`; every `deliver` step lists both in its `in`, and the workflow has no `plan` step. The rules `protected-path`, `change-size`, `deleted-test` and `binary-or-large` are off and `secret` only warns. The delivery is one commit, described from the update and the risk report: each update with its old and new version, risk and reason, the database upgrades and that a file revert does not undo them, pending items and items outside constraints. Its change request takes no `/convey revise` and no automatic catch-up.

## Steps

Every step has `kind` and may have `timeout` (such as `10m`, `7d`), `retries`, `backoff` (such as `30s`), `revises` (the
step whose output this one replaces under that name) and `optional` (a failure loses the step's output, not the run).

| kind | fields | defaults |
| --- | --- | --- |
| `command` | `run`: a shell command; `network: open`: any public host on ports 80 and 443 for this step alone, only in a shared workflow in `factory/workflows/` | |
| `gate` | `gates`: `project`, or a list of `{ name, run, report: { format: junit, path } }`; `record: baseline` | |
| `agent` | `agent`, `in`, `out`, `continues`, `pictures`; `network: open`, as for `command`, while the agent runs | `in: []`; `timeout` is the agent's `limits.minutes` + 1, rounded up |
| `mcp` | `server`, `tool`, `args`, `out` | `args: {}` |
| `human` | `question`, `choices`, `auto` | `choices: [approve, reject]` |
| `deliver` | `in` | `in: []` |
| `update` | none | |
| `browser` | `in`, `checks`, `judge` | `in: []` |
| `preflight` | none | `timeout: 2m` |
| `site` | none | `timeout: 30m` |
| `capture` | `compare` | `timeout: 30m` |
| `site-check` | none | `timeout: 30m` |
| `site-update` | `repair` | `timeout: 60m` |
| `site-verdict` | none | `timeout: 1m` |

- `in` lists the steps whose output a step reads; a name ending in `?` may be missing, and `step.field` reads one field.
- `out` is the JSON Schema of an agent's or tool's result, written inline. `continues` is how many new sessions an agent
  that runs out of turns may go on in; `pictures` names the browser step whose pictures it is shown, or a capture with
  `compare`, whose differing pairs it is shown both pictures of every part of.
- `question` is a template: `{{ticket.id}}`, `{{plan.summary}}` and the like.
- `gates: project` is the project's own gates (`projectGates` in TypeScript).
- `preflight` checks a site project's snapshot folder and `.claude/ab-screenshot.json` at the base commit before anything
  costs money (see "Site projects" in the README). It lists every problem at once and its failure ends the run
  `needs_person`. A project that offers a workflow with one needs `site` settings.
- `site` loads a site project's snapshot into the run and serves the site at `http://localhost:8080`. The project and
  its environment both need `site` settings.
- `capture` photographs every page of `.claude/ab-screenshot.json`, full page at 1440 px, and keeps the pictures as run
  artifacts. It needs `site` settings and a `site` step that has run before it. A capture without `compare` is the
  baseline: if a page does not load, the run ends `needs_person` before anything is changed. A capture with
  `compare: <baseline capture step>` photographs the pages again and pairs each page with the baseline's. A pair differs
  when the decoded pixels or a picture's size differ, or the HTTP status, the load error or the PHP errors changed. Its
  output's `changed` names the pages that differ and `pairs` gives each page's reasons. A page that does not load there
  is recorded as differing, and the run goes on. `compare` must name a baseline capture step that has run on every path.
  Its output's `differs` is true when any pair differs.
- `site-check` comes after a `site` step and opens the network, so only a shared workflow may hold one. It installs the
  locked Composer dependencies, when there is a `composer.json`, then lists what WordPress and Composer offer in
  `offered`; `nothing` is true when nothing is offered. A failed install ends the run `needs_person`.
- `site-update` with `repair: <agent step>` is the recheck after that agent repaired a failed update: it installs again,
  reruns the database upgrades and the pending check, recomputes `updated` against the base commit's lock, and lists the
  agent's `changes` in `repairs` and the files changed since the update in `repairFiles`. A package the repair removed,
  downgraded or moved to a new major, and a changed theme or plugin outside Composer, is pending. When the agent did not
  run, it hands on the update's result unchanged and runs nothing. The update's `repairable` is true when a Composer
  command failed; a Composer dry run that does not resolve is pending. An agent step with `network: open` never leads to
  the dependency stage.
- `site-verdict` passes a site update when the judge agent, whose `pictures` names the compared capture, found no page
  materially different and the `site-update` step's second check left nothing pending. A fail ends the run `needs_person`.
- `auto: unprotected` (the only value; anything else fails validation, as does a step whose `choices` lack `approve`):
  at the step's first visit, when the newest plan lists no protected files, the engine approves it itself and the run
  goes on without waiting. The journal records `gate.opened`, then `gate.answered` with `choice: approve` and
  `via: auto`. A plan that lists a protected file, and a later visit (a plan made again after a rejection), wait for a
  person as without it.

```yaml
steps:
  baseline: { kind: gate, gates: project, record: baseline, timeout: 10m }
  lint: { kind: gate, gates: [{ name: test, run: npm test, report: { format: junit, path: junit.xml } }] }
  approve: { kind: human, question: "Approve {{ticket.id}}?\n{{plan.summary}}", timeout: 7d }
  look: { kind: mcp, server: tracker, tool: lookup, args: { project: web } }
  deliver: { kind: deliver, in: [plan, implement, fix?], timeout: 5m, retries: 2, backoff: 30s }
```

## Agents

`agent:` (and a browser step's `judge:`) is either the name of an agent defined in `factory/agents/`, or of one written
inline in a TypeScript workflow, or an inline agent:

```yaml
agent:
  name: writer
  model: claude-opus-5-5
  prompt: { file: writer.md }      # relative to factory/agents/; the loader reads its text
  tools: [Read, Edit, Bash]        # default []
  mcp: []                          # default []
  limits: { turns: 40, minutes: 20 }
  atTurnLimit: Return what you have now.
```

An agent written inline in one YAML file cannot be named in another: write it in `factory/agents/`, or inline again
(an anchor reuses it within a document). Two agents with one name and different content are an error.

## Schemas

`out` holds JSON Schema as YAML. An anchor writes a schema once and reuses it within a document:

```yaml
plan: { kind: agent, agent: planner, out: &Plan { type: object, required: [summary], properties: { summary: { type: string } } } }
replan: { kind: agent, agent: replanner, in: [plan, approve], out: *Plan, revises: plan }
```

## Flow

A flow is a list of nodes, run in order:

- a step id: `implement`;
- `branch: { on, cases, else }`: runs the list of the case whose key is the value at `on` as text, else `else`;
- `loop: { step, onFail, max, until, asks, giveUp }`: runs `step`; while it fails or `until` does not hold, runs
  `onFail` (one step or a list) and `step` again, at most `max` times. `asks` is a list of `{ gate, step, when }`: a
  person is asked (`step`) instead of the fixer when `gate` fails and `when` holds. `giveUp` ends the run as needing a
  person with rounds left;
- `settle: { update, check, fix, review, until, max }`: merges the newest target branch in, runs `check`, then `fix` and
  `review` until `until` holds, at most `max` fixes;
- `stop: needs_person`, `failed` or `cancelled`.

A loop's `onFail` may name a human step the flow ran before it: the standard workflow asks a question again with
`loop: { step: refine, onFail: clarify, max: 2, until: { field: refine.needs_input, op: eq, value: false } }` after
`clarify`, so a plan that still has a question after its answer asks again, at most 2 more times, then needs a person.

A condition is `{ field, op, value }`, with `op` one of `eq`, `ne` (both compare with `value`), `empty` and `notEmpty`.

```yaml
flow:
  - plan
  - branch: { on: plan.needs_input, cases: { true: [clarify, refine], false: [] } }
  - loop: { step: approve, onFail: replan, max: 2, until: { field: approve.choice, op: eq, value: approve } }
  - loop: { step: verify, onFail: fix, max: 2, asks: [{ gate: verify, step: protect, when: { field: verify.askProtected, op: notEmpty } }] }
  - settle: { update: update, check: remerged, fix: mend, review: rereview, until: { field: rereview.blocking, op: empty }, max: 2 }
  - deliver
```

## Variants

`extends` builds a variant of another workflow, YAML or TypeScript, as `extend` and `withBrowser` do in TypeScript. A
project's own workflow may extend a shared one or another of the project's own.

```yaml
id: revise-and-merge-base
title: Revise merge request on the merged base
extends: revise-merge-request
replace: { revise: { kind: agent, agent: reviser, in: [merge] } }      # step id → a new step
insert: [{ id: merge, before: revise, step: { kind: command, run: git merge main } }]   # or after:
remove: [review]                                                       # and the loops of those steps
```

`browser` first adds the browser step, as `withBrowser` does: after the `verify` loop and again after the `review` loop.
`reads` are the steps the browser step reads; `fix` is the fixer's step. With `checker` and `fixChecks` (steps) the
ticket checks are written and run too, with `judge` (an agent) taking the second look. `replace`, `insert` and `remove`
then apply to the result.

```yaml
extends: revise-merge-request
browser: { reads: [revise], fix: { kind: agent, agent: fixer, in: [revise, browse] } }
```

## Errors

Every error names its file, and the document when the file has several: `factory/workflows/x.yaml: document 2: step
"plan": agent "planner2" is not defined`. A parse error gives its line and column. An unknown key, step kind or agent,
`type` other than `workflow`, an `extends` of a workflow that does not exist, and a change `extend` refuses are load
errors; a flow that names a missing step, and wrong types, are reported by `convey validate`, as for TypeScript.
