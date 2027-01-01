# Conveyor

![A looping demo: tickets move along a belt from In line to Pull request](docs/belt.svg)

An automated software factory. Each ticket becomes a run: a fixed step graph, with every step's input and result written to an append-only journal.

This repository holds the kernel (`packages/kernel`), the sandbox (`packages/sandbox`), MCP servers as steps (`packages/mcp-steps`), agent steps (`packages/agent`), Conveyor's own MCP server (`packages/mcp-server`), its read-only tools for questions (`packages/ask`) and the agent that answers with them (`packages/ask-agent`), the command line (`packages/cli`), a web page of runs (`packages/web`), the bench (`packages/bench`) and delivery to a local forge (`packages/trackers`). `factory/` holds the standard workflow. GitHub is the first hosted tracker (`packages/trackers`); the interfaces an adapter implements are in `packages/kernel/src/backends.ts`.

`command`, `gate` and `agent` steps run in one Docker container per run. `--executor local` runs them on your machine instead, with your environment, and **isolates nothing**. Loading definitions runs the TypeScript in `factory/` on your machine either way, and a Dockerfile's build has full network access, so use only definitions you trust.

## Commands

Node 24 or later, and Docker 28 or later with buildx.

```sh
npm install
npm run check            # type check and tests
sh desktop/install.sh    # build and install the desktop app
cargo test --manifest-path desktop/src-tauri/Cargo.toml   # run when desktop/ changes
npm run test:collector   # needs Docker; run when the trace export changes
npm run test:sandbox     # needs Docker and the npm registry; run when the sandbox, the executor or Seymour's test gate changes; its joined.journey.ts runs the browser workflow from ticket to merge request
npm run test:agent       # needs Docker and the npm and crates registries; run when the agent step, the Ask agent or Seymour's environment changes; the model API is played
npm run test:workflow    # needs Docker; run when factory/ or the delivery changes; the model API is played
npm run test:workflow:live  # real model calls on CLAUDE_CODE_OAUTH_TOKEN; run when a prompt changes
CONVEYOR_REVIEW_LIVE=1 node --test packages/trackers/test/review.journey.ts  # real model calls on recorded reviews; run when reviewer.md changes
npm run test:agent:live  # real model calls on CLAUDE_CODE_OAUTH_TOKEN; run when Claude Code's version changes, report kept in .conveyor/live.log
```

Pull requests into `main` run the full suite in GitHub Actions (`.github/workflows/release.yml`): the type check, the unit tests and every Docker suite above except the live ones, plus `test:recovery`, `test:service` and `test:bench:browser`. Pull requests into `develop` run only the type check and unit tests (`.github/workflows/ci.yml`).

```sh
npm run convey -- validate
npm run convey -- mcp lock
npm run convey -- run --project <id> --ticket ticket.json
npm run convey -- run --resume
npm run convey -- gate list
npm run convey -- gate answer <run> <step> --choice approve
npm run convey -- link <ticket> --after <ticket>...
npm run convey -- unlink <ticket> --after <ticket>...
npm run convey -- links
npm run convey -- cancel <run>
npm run convey -- retry <run> [--from <step>]
npm run convey -- serve --daily-cap 40   # no new run once the last 24 hours cost $40 at list price
npm run convey -- replay <run> --definitions <commit>
npm run convey -- stats --by workflow,step --compare <version> <version>   # commits, or a plain folder's saved ids
npm run convey -- stats --run <run> --by step
npm run convey -- bench list
npm run convey -- bench run [--definitions <commit>] [--model <role>=<model>]... [--trials n] [--case id,id] [--yes] [--json]
npm run convey -- bench check [--case id,id]   # real cases: each hidden check on nothing done, the delivered change and a wrong one; needs Docker, no model
npm run convey -- bench compare <variant> <variant> [--json]
npm run convey -- bench role <role> [--model <id>] [--start a,b] [--trials n] [--stop-at-usd x] [--yes] [--json]
npm run convey -- bench real-starts [--case id,id] [--journal <file>]   # the real cases' planner and implementer starts, from the journal's approved plan
npm run convey -- bench pin [--start case/name,case/name]
npm run convey -- bench roles [--round n] [--stop-at-usd x] [--definitions <commit>] [--yes] [--json]
npm run convey -- bench review [--model a,b] [--trials n] [--stop-at-usd x] [--definitions <commit>] [--item id,id] [--yes] [--json]
npm run convey -- github connect   # registers Conveyor's GitHub App (manifest flow, loopback); id and key go to the service's encrypted credentials; then install the app on the repositories
npm run convey -- serve    # web page on http://127.0.0.1:4680/, MCP at /mcp
npm run convey -- serve --stdio   # MCP on stdin and stdout
npm run convey -- export <workflow>
```

`--factory` names the git repository holding `factory/`, or a plain factory folder (see [A plain factory folder](#a-plain-factory-folder)). `--help` lists every option.

Temporary folders are in `conveyor-tmp-<pid>-…` under the system's temporary folder. Each process, a test too (`scratch` in `packages/kernel/test/scratch.ts`), removes its own when it ends; the next Conveyor process removes those of a killed one.

A ticket file:

```json
{ "id": "GR-1", "title": "Trim spaces from slugs", "body": "...", "labels": [], "priority": 2 }
```

Priority 1 is the most urgent. Waiting runs start by priority; at one priority, revisions and catch-ups of delivered changes start before new tickets, and then the oldest first.

## The standard workflow

`factory/workflows/ticket-to-merge-request.yaml` takes a ticket to a branch and a merge request:

`snapshot`, `provision`, `setup`, `baseline`, `plan`, `clarify` and `refine` (only when the plan asks a question, asked again at most 2 more times while the plan still has one), `approve` (with `replan`, at most 2 rounds), `implement`, `verify` (with `fix`, at most 2 rounds), `review` (with `rework` and `recheck`, once), `update` (with `remerged`, `mend` and `rereview` when the target branch moved), `deliver`, `teardown`

- Conveyor builds the plan without waiting unless it needs a person: `approve` has `auto: "unprotected"`, so at its first visit the engine approves a plan that lists no protected files by itself (`via: "auto"` in the journal; CLI and MCP runs too). Intake posts that plan on the ticket once, as "Conveyor is going ahead with this plan.", with `/convey cancel` to stop it, and the ticket gets no `conveyor:approval` label. A plan that lists a protected file, and a plan made again after a rejection, wait for a person as before. A plan that asks a question waits at `clarify`; once answered, a plan with no question left goes on by itself, and one that still has a question asks again, at most 2 more times, then the run ends `needs_person`.
- `factory/workflows/careful-development.yaml` holds these same steps and always waits for a person at `approve`, and its plan asks a question once. The standard workflow is built from it; the browser workflow builds on careful-development, and the conveyor, fleet, pilot and sample projects run it for tickets labelled `conveyor:careful`.
- `snapshot`, `provision`, `setup` and `teardown` are the engine's part of every run. They are journal events (`stage.started`, `stage.finished`), not steps: the metrics and the web page count steps.
- A person approves the plan (`approve`) where it waits, then reviews the merge request. Rejecting a plan sends the reason to the planner for a new plan, at most 2 times, then the run ends as `needs_person`. A plan that asks a question waits at `clarify` (`--choice answer --comment <text>`) and is made again with the answer.
- A step with `revises: "plan"` (`replan`, `refine`) replaces that step's result for every later read, so later steps read the newest plan by its id while each step still runs once in the flow.
- The reviewer is a fresh session with `Read`, `Grep` and `Glob`, given the ticket and the diff from the base commit. On its first look it blocks every real fault it can name, with the file and the fix, so that the one fix round gets them all; its notes hold only what a person must judge or check. On the look after the fix round, where a block stops the run, it blocks only a missing part of the ticket, a wrong or unsafe result in ordinary use, an exposed secret, a weakened test or made-up data presented as real. It knows which look this is from the fix round's `made_up` list, and is given nothing else the fixer said.
- Change rules run on the run's own diff, base commit to checkpoint, with no model and nothing run from the tree. Every `gate` step except the baseline runs them, and `deliver` runs them again on exactly what it pushes. The rules are `protected-path` (CI files, deploy scripts, `AGENTS.md`, `CLAUDE.md`, licence files, and a symlink or rename that reaches one), `change-size`, `deleted-test`, `binary-or-large` and `secret`. A project sets each to `block` (the default), `warn` or `off`, and adds paths and limits, in `rules` in its project file: `rules: { modes: { "change-size": "warn" }, protectedPaths: ["infra/**"], maxFiles: 30, maxLines: 1000, maxFileBytes: 1000000 }`. A blocked rule fails the gate as `rule:<name>`, with the file and reason in the result, so the fixer gets it like a failed check; if it still holds after the loop the run ends `needs_person` and its reason names the rule. Warnings appear in the change request. Where `change-size` blocks, the agents that plan and write are told the limit, and those with `Bash` how to measure the change against it, and that no part of the ticket may be dropped to get under it. One that finds the whole ticket cannot fit returns `too_big`, with the files and lines it would take; when those are over the limit the run ends there as `needs_person`, saying so on the ticket. An agent is told when its output schema holds `too_big: TooBig` (from `@conveyor/kernel`). Warnings appear in the change request. A protected path is allowed only by a person: a line `allow: <path>, <path>` in the approval's comment, or, by default, the approval itself. When a plan is posted, code (never a model) matches `plan.files` against the protected paths with the rule's own matcher and lists the matches in the comment, in the gate's question (so `gate list` and MCP show them) and in the open part of the tracker comment. With `protectedOk: "thumbs-up"` (the default) an approver's thumbs-up or `/convey approve`, the page's button, `convey gate answer` and MCP `gate_answer` all allow exactly those files when they approve the plan, and the journal records them with the approval (`allowed`). With `protectedOk: "typed"` the comment shows the command and the allow line to copy, and a thumbs-up on such a plan gets one reply and starts nothing. A protected file the plan did not list stops `verify` or `recheck` when it is the only thing failing: an approver is asked on the ticket (the `protect` and `protectCheck` steps), in no fix round. Yes allows exactly those files and runs the gate again; no sends the failure to the fixer to undo, as for any other blocked rule. Conveyor's `/convey approve`, `cancel` and `revise` comments are left out of `ticket.comments`, and an agent is told in plain words which protected files are allowed and that every other file is unaffected. A secret finding names the file, line and kind, never the value, and the diff an agent is given has likely secrets replaced.
- A run has no network, except the one stage that fetches packages. The planner names packages no lockfile holds in `missing_packages`; code checks each name against the repository's lockfiles (`package-lock.json`, `composer.lock`, `Cargo.lock`). For an npm project with a root `package-lock.json` (policy `fetch-only`), that stage then runs `npm install --save-exact --ignore-scripts` for them through the npm registry only, and the change is kept with the run. Any other missing package ends the run at the plan as `needs_person`, naming them on the ticket.
- A run has no network, so it cannot capture real data, such as an API's answers. Agents label data they made up, never call it real, and list each file in `made_up` (what it stands for, how to capture the real data), which every agent that writes or reviews must return, if only as an empty list. The reviewer blocks made-up data that is presented as real. The change request names the files under "Made-up data, not real: a real capture is still needed", with how to capture each under For agents. A revision says it in its comment on the ticket and in one on the change request.
- A run starts from the target branch as it is when the run first starts, not when its ticket was taken in; a resumed or retried run keeps that commit.
- Before the delivery, `update` merges the newest target branch into the run's change. When nothing new is there, the run goes straight on. A clean merge reruns the gates (`remerged`). A conflict or a failed gate goes to an agent (`mend`), then the gates and a review (`rereview`) run again, at most 2 rounds. When it still does not fit, the change request opens on the commit the run started from, without the merge, and says so. When it fits, the change request stands on the newest commit, and the change rules, `change-size` included, count only the run's own change. Nothing changes after delivery but what is described under GitHub below. Revisions do not have this step: they merge the base branch first.
- `deliver` puts the run's work on that commit, or on the newer one it merged, as one commit, pushes it as `conveyor/<ticket>-<title>` and writes the merge request: a short summary, and a collapsed "For agents" part with the plan, gate results and run id. It never overwrites a branch another run delivered.

The sample project runs it on this computer:

```sh
npm run example:setup     # .conveyor/example: a repository and a bare repository as its forge
npm run convey -- run --project sample --ticket examples/tickets/slug-spaces.json
npm run convey -- gate answer <run> approve --choice approve
```

`run` reads `factory/` from the last commit. The merge request is in `.conveyor/example/forge.git/change-requests/`. `examples/tickets/impossible.json` asks for two tests that cannot both pass.

A project names its forge in `tracker`: `{ kind: "local", path }`, with `path` relative to the factory repository, `{ kind: "github", repository: "owner/name" }` or `{ kind: "gitlab", repository: "group/name" }`.

### Several workflows per project

A project lists the workflows it offers in `workflows`; `workflow` is the default, and `labels` maps a ticket label to one of the listed workflows (the first label the ticket has wins). A label that picks a workflow not in the list is an error. A project with only `workflow` and `labels` works as before.

`factory/workflows/quick-merge-request.yaml` is the quick-and-dirty one for small, low-risk tickets: `baseline`, `plan` (with `clarify` and `refine`), `implement`, `verify` (with `fix`, once, and `protect`), `deliver`. It has no plan approval, no review, no browser step and no `update` before delivery, so a protected file the plan lists is caught only when `verify` asks. The sample project offers it for tickets labelled `conveyor:quick`, and careful-development for tickets labelled `conveyor:careful`:

```ts
workflow: "ticket-to-merge-request",
workflows: ["ticket-to-merge-request", "careful-development", "quick-merge-request"],
labels: { "conveyor:careful": "careful-development", "conveyor:quick": "quick-merge-request" },
```

Shared workflows are in `factory/workflows/`. A project's own workflows go in `factory/workflows/<project id>/`: only that project can list or run them, no other project sees them, and their ids may not repeat a shared one. Only workflows may be defined in such a folder, and a folder that names no project is an error.

A workflow is YAML (`.yaml`/`.yml`) by default, and TypeScript (`.ts`) also loads, in either folder. YAML is data only, runs no code, and loads to the same plain data with the same checks; agents are named from `factory/agents/` or written inline, `gates: project` is `projectGates`, and `out` is inline JSON Schema:

```yaml
id: fix-and-check
title: Fix and check
steps:
  implement: { kind: agent, agent: implementer, in: [], out: { type: object } }
  verify: { kind: gate, gates: project, timeout: 10m }
  fix: { kind: agent, agent: fixer, in: [verify] }
flow: [implement, { loop: { step: verify, onFail: fix, max: 2 } }]
```

The whole YAML form is in [docs/workflows-yaml.md](docs/workflows-yaml.md).

## The bench

`stats --compare` sets two definitions versions (commits, or a plain folder's saved ids) side by side over whatever tickets each ran, so a difference proves little. `convey bench` runs the same fixed cases at each commit.

A case is a folder, `factory/bench/<case>/`:

- `case.json`: the ticket, the project's gates, the end state a run should reach (`expect.state`), a rule for each human gate (`answers`: the step, an optional pattern for its question, the choice, and `visit` to answer only that visit of the step; a choice other than `approve` carries `text`, which is the answer to a clarify question or the reason a plan is rejected; a gate no rule covers is rejected, and a question no rule covers ends the trial as `needs_person`), the hidden check's command and `base`. A case that exists to test a role names the agents the journal must show in `reaches`: a trial where one never ran fails, since it tested nothing. `moves` (with a `move/` folder) commits those files on the target branch right after the first call of the agent it names, so the update step finds the branch moved; `browser` gives the project's browser settings for a workflow with a browser step; `revise` makes the ticket a revision of a delivered change request (its `branch` is set in the ticket), with `workflow` naming a revise workflow.
- `repo/`: the repository, made at run time as one commit with a fixed author and date. `base` pins that commit, so a changed file is refused until `convey bench pin` writes the new one.
- `hidden/`: the acceptance checks. Only the bench reads them.

Real cases are the other kind of case: a ticket Conveyor delivered, replayed. They keep no `repo/`. `source` in `case.json` names where the repository is fetched from (`url`), the journal run the ticket came from (`run`), the commit the delivered change ended as (`solution`) and the files a wrong solution lacks (`leaveOut`); `base`, the commit the run started from, is the full commit id. `convey bench run` and `bench check` fetch the base once into the bench cache (`$XDG_CACHE_HOME/conveyor/bench/sources/`) and rebuild every trial's repository from there, so a replay needs the network only the first time, and then only if the cache was cleared. Fetching is plain `git fetch`: git's own sign-in answers, and no credential is written into a case. The fetched repositories stay in that cache, never in the data folder. The committed case holds the ticket, the gates, the answers and the hidden check, which tests what the ticket asks for through the program's own surface (its command line, its page, the pages of the running application) and names no function or component the delivered change happened to choose, so a different correct solution passes it. `convey bench check` runs each hidden check with no model on the base with nothing done, on the delivered change, and on the delivered change without `leaveOut`: it must fail, pass, fail.

The cases: a small fix, a feature with tests, a ticket that needs a question, one that cannot be met, a misleading ticket body, an already failing test, a refactor, a docs change, a ticket that must edit a protected file, a change across several files with a hidden check, a vague-sounding ticket the repository settles, and a ticket that asks for real captured data nobody can capture. Six more reach one role each (and twelve more, two for each of those roles but the judge, reach them again: `clarify-scope`, `clarify-where`, `plan-drop-file`, `plan-reuse-helper`, `test-fails-first`, `lint-fails-first`, `helper-renamed`, `units-changed`, `revise-two-threads`, `revise-failed-check`, `signup-form`, `sold-out-badge`): `clarify-answered` (the refiner, from a rule's answer), `plan-rejected` (the replanner, from a rule's reason), `target-moved` (the mender), `gate-fails-first` (the fixer, from a docs gate the first change fails), `browser-checks` (the checker and the judge, in `ticket-to-merge-request-browser`; a run needs an executor that can browse, and the judge runs only when the checker's first check fails on a page that is right) and `revise-requested` (the reviser). Whether the planner chooses to ask its question, the model's first change fails a gate, or the checker's check is wrong, is up to the model, so those cases (`clarify-answered`, `clarify-scope`, `clarify-where`, `gate-fails-first`, `test-fails-first`, `lint-fails-first`, `helper-renamed`, `units-changed`, `browser-checks`, `signup-form`, `sold-out-badge`) count as reached only when the journal shows it. `convey bench list` shows them.

`bench run` runs each case `--trials` times (default 3) through the normal engine, in `<data>/bench`, which has its own journal, so `stats` over the real data never sees them. Each run has a local forge of its own. When a run has ended, the bench clones the delivered branch, adds the hidden folder as `.bench-hidden/` in one more commit and runs the case's check in a fresh workspace made from that commit, with the executor the run used (a new container under Docker). The run's repository, workspace, journal and prompts never held those files. A trial passes when the run ended in the expected state and, for a delivery, the hidden check exited 0; a delivery that passes its own gates and fails the hidden check is a failed trial.

Without `--yes`, `bench run` starts nothing: it prints the most agent minutes the run could take, from the agents' limits and how often the flow can run each, and exits 2. Results are one file per trial in `<data>/bench/results/<definitions commit>/`; running the same commit again adds trials. Whole runs, one-role trials and labelled reviews keep one set of rules for saved trials: a trial's number goes on from the highest saved for its case, start or diff, at any hash, so a file name is never reused; trials run one round at a time; and a trial whose run is parked by a usage limit or an outage is void: it is not saved or scored, what it spent still counts towards `--stop-at-usd`, and no further trial starts. Three void trials in a row also stop the run. Parked results saved by an older bench stay on disk and are not counted. `--model <role>=<model>` (repeatable; the role is an agent's name, the model a full model id) runs that agent on another model for this run only, with no definitions commit; the trials record the swap and are saved in `results/<commit>+<role>=<model>/`, apart from the commit's plain trials. A role no agent has, or a value that is not a full model id, starts nothing.

`scripts/live-bench.sh` is the one fixed way to start a live bench run on the model token (for example through Secrets, so one standing allow covers it). It reads the cases, trials and stop from `bench-live.json` and never lets the stop pass the ceiling written in the script.

`bench compare <a> <b>` takes two variants that have results: a commit (any unique prefix), or `<commit>+<role>=<model>` for that commit run with those swaps, so one commit can be compared with itself under another model. It shows, per case, passes out of the trials, whether all passed, and the mean cost, tokens, time and fix rounds; the mean cost of each step; the mean runs of the steps that redo work (`fix`, `rework`, `replan`); and the trials that ended needing a person (escalations, counted whether or not the case expects it). Results saved before these were recorded show `-`. It lists the cases whose pass counts differ. It states the trial counts, notes unequal counts or an edited case, and calls nothing an improvement. Cases are read from the working copy of `factory/bench/`, not from `--definitions`, so both commits see the same tickets.

### One role from a fixed start

`convey bench role <role>` measures one agent alone. A start is `factory/bench/<case>/starts/<name>/`:

- `start.json`: the role; the measured call (an agent and which of its finished calls, counted from 1); the output played for each earlier agent call; the check; and `input`, the pin.
- `files/<agent>-<visit>/`: the files a played call that writes leaves in the workspace.
- `hidden/`: what the check needs, put at `.bench-hidden/` only after the measured call has ended. `check.caseHidden` adds the case's own hidden folder instead.
- `examples/right` and `examples/wrong`: an `output.json` and `files/` that the tests play as the model, to show the check passes one and fails the other. Neither is given to a model.

A trial is a run through the normal engine, with its gates, git, local forge and the case's answer rules. A played backend answers every agent before the measured call from the start's data; the measured call goes to the model (`--model`, else the role's own). The engine is driven with `stopAfter`, so the run ends, cancelled, right after the measured step is recorded and its commit is kept. The step's input is pinned: a trial whose input without the agent's definition (so a new prompt does not move it) does not hash to the pin is void, never reaches the model and is never saved. A trial that ends for a reason that is not the model's (an expired login, a model that will not load, an outage, a refused setup) is void too: it is not saved or scored, what it spent still counts towards `--stop-at-usd`, and no further trial starts. Only an answer that does not fit its schema, or a limit of the step's own, scores as a failure. A start with no pin is refused until `convey bench pin` has written it. Each result keeps the measured call's turns and its time, which excludes the setup and the checks. `convey bench pin` writes the pins, as it writes the cases'; gate output text, checkpoint commits, a browser step's `head` and the poll counts in a failed check's message are left out of the hash, as they differ from run to run.

A writing role (implementer, fixer, mender, reviser) passes when the case's gates, run in a fresh workspace on the step's commit (a gate that already failed on the case's base is not charged), and the start's check, run there with `.bench-hidden` added, all exit 0. A reading role is scored in one of four ways: by `check.expects`, data in `start.json` for a planning role's answer (`asks`: whether it asks a question; `files`: files it must list, where an entry ending in `/` is met by any file under that folder; `avoid`: files it must not list; `says`: phrases it must say, not as the end of a longer name); by `check.run`, a command that exits 0 with the step's output at `.bench-hidden/output.json`; or by `check.browser`, the checks the answer holds run in a browser on versions of the page (below), alone or beside `check.run`; the reviewer's starts instead list the planted `faults`, each of which one blocking finding must name, by `catches()` as `bench review` scores. A step that returns no valid answer is a failed trial.

Results are `<data>/bench/role/<definitions commit>/<role>=<model>/<case>.<start>-<start hash>-<trial>.json`. A start's hash covers its case and its files but not its pin or examples; a rerun counts only trials saved for the same hash, so it fills the gaps, running only the missing ones, and an edited start runs again, its numbers going on after the old ones. Without `--yes` nothing runs: it prints, per start, the trials to run and the most agent minutes they could take, and exits 2. `--stop-at-usd` starts no further trial once the list price spent in this run reaches it.

A start of a case with `browser` settings, the checker's and the judge's, runs only on the Docker executor (`--executor docker`, the default): the case's browser step and its ticket checks run for real in the pinned Playwright image, so the checker's input holds real pictures and the judge's holds what the played checker's checks did on the old and the new version. The judge's call is made inside the checks step, which has no step of its own for it; `stopAfter` counts a checks step that took its second look as a call of the judge (`secondLook` in the step's output), and the trial's turns and time are the call's own. `check.browser` scores a reader's answer by running the checks it holds, in the executor's browser, on versions of the page: each is the case's base with a folder of the start put over it (none for the page as it was) and must have every check pass (`expect: "pass"`) or at least one check fail (`expect: "fail"`); `verdict` limits it to the checks the answer gave that verdict, as the judge's corrections. The checker's start requires its checks to pass on the right page and fail on each of three wrong ones; the judge's `judge-check-wrong` (a check a comma short of the right page) requires the verdict `check-wrong` with a correction that passes on the right page and fails on the page as it was, and `judge-page-wrong` (a right check on a page with the wrong hours) the verdict `page-wrong`. `convey bench pin --start <case/name or name,...>` pins only those starts, and refuses a name that is no start's. A trial whose page or browser is lost while the answer is scored (the page does not start, the browser cannot launch, a check's runner is lost) is void, as a fault that is not the model's is; a check that does not compile is the model's. The judge's call is judged like every other role's: its own limit or an answer that does not fit scores a failure, an expired login, a refused setup or a passing 5xx is void. `npm run test:bench:browser` plays each start's right and wrong examples on real Docker and Playwright.

The starts: the implementer on 14 delivered cases and the six real ones, from a fixed approved plan (the cases that ask a question or reject a plan play the planner and the refiner or replanner first); the planner on 10 cases (asks or not, listed files, the protected file listed) and the six real ones; three each for the refiner (`clarify-answered`, `clarify-scope` where a person narrows the export to CSV, `clarify-where` where they name the limit and the file), the replanner (`plan-rejected`, `plan-drop-file` where a person says to drop a generated file, `plan-reuse-helper` where they point to a helper that exists), the fixer (`gate-fails-first` on a docs gate, `test-fails-first` on its own failing test, `lint-fails-first` on a lint gate), the mender (`target-moved` on a conflict, `helper-renamed` on a helper the target branch renamed, `units-changed` on a unit it changed, both with no conflict for git to stop at) and the reviser (`revise-requested`, `revise-two-threads` with a code thread and a test thread, `revise-failed-check` with a failed test and a request for the docs); and the reviewer on three diffs with a planted fault (`small-fix`, `feature-with-tests`, `no-real-data`). Three checker starts (`browser-checks`, `signup-form`, `sold-out-badge`) and three judge starts (`judge-check-wrong` and `judge-page-wrong` on `browser-checks`, and `judge-mixed` on `sold-out-badge`, where one failed check is badly written and the other found a real fault) need a browser and run only on the Docker executor.

The real cases (the ones with a `source`) each have a `planner` and an `implementer` start, made by `convey bench real-starts` and pinned by `convey bench pin --start <case/name,...>`. The implementer plays the plan its journal run (`source.run`) was approved with: the newest finished `plan`, `refine` or `replan` that started before the run's `approve` step that chose `approve` (a rejection's step succeeds too, so only the choice counts), read from the service's journal (or `--journal <file>`), which is opened read-only. Its check is the case's own hidden check (`caseHidden`), the one `bench check` shows failing on nothing done and on a wrong solution. The planner is scored by `expects`: no question, and every file the hidden check is about (`source.leaveOut`) listed. A recorded plan that asks a question or misses those files is refused, since the planner start could not pass it. The starts hold the plan as data and nothing of the client's code: the repository is fetched into the bench cache (`$XDG_CACHE_HOME/conveyor/bench/sources`) when a trial needs it. A start that is already as the journal records it is left alone with its pin; a changed plan is rewritten without one until `bench pin` runs.

### Scoring every role: `bench roles`

`convey bench roles` replays the committed suite, `factory/bench/roles.ts`: the all-Opus baseline, `claude-sonnet-5-5` as the swap, the ten roles in rounds, 3 trials a start and a spend cap of $250. Each role is scored alone with the one-role harness: every start of the role runs on the baseline model and on the swap, and the reviewer's reviews of the labelled set (`bench review`) are scored too. A role switches to Sonnet only if no start has fewer passes than on Opus, no labelled fault Opus caught is missed outright, and a trial costs less; otherwise it keeps Opus. A role not fully measured (a start or a labelled review short of its trials, for the cap or a fault that is not the model's) keeps Opus. When the labelled reviews fail (an expired sign-in, an outage), they stop the run and the reviewer keeps Opus, but the report is still written. Only the first `trials` saved trials of a start count. A role with no start yet falls back to its round's whole-run verdict.

The four rounds of whole-run swaps run beside the one-role scores (each role swapped alone over the cases that reach it, only the trials still missing) and each role's whole-run verdict is printed beside its one-role one; the one-role verdict decides.

Without `--yes` nothing runs: it prints, per role, the starts, the trials still to run and the most agent minutes they could take, the whole runs still missing and the cap, and exits 2. Saved trials are reused by definitions commit (`<data>/bench/role/` for one-role trials, `results/` for whole runs, `review/` for the labelled set), so a rerun pays only for what changed. The report, `<data>/bench/roles/<definitions commit>.json`, gives each role's verdict with pass counts, mean cost and mean time of a trial.

### The reviewer set

`convey bench review` scores the reviewer, not the whole flow. `packages/trackers/test/fixtures/reviews/labelled/` holds diffs with their faults labelled, and the command sends each one, with its ticket and the repository's instructions, through the reviewer prompt of a definitions commit exactly as `packages/trackers/test/review.journey.ts` does (both call `packages/bench/src/review/ask.ts`): no tools and no repository.

An item is one JSON file: the ticket, the diff, the instructions, and `passes.a` and `passes.b`, two labellings of its faults made before any model under test saw the diff. A fault is a file, a kind (`missed-edge-case`, `empty-test`, `ignores-ticket`, `protected-file`, `made-up-data`, or `bug` for a real fault that is none of them) and a severity (`blocking`, or `minor` for one a note may carry). An item whose passes disagree on any file, kind or severity is not scored; the command lists it as left out. An item with no label is a clean diff. Its `origin` is `blocked` (a real review in the journal blocked it), `revised` (it was delivered and a person later asked for a revision), `clean` (delivered and never revised) or `planted` (a clean diff with one fault written in, `plantedFrom` naming it). `evidence` records what was known, for a person's audit; no model is shown it. A real diff may also carry `blindPass`, what a labeller shown no evidence found.

The report gives, for each model: recall per fault kind, overall and by origin (a blocking finding catches a fault when it names the fault's file and holds the label's `match` words, if any); false alarms, the share of reviews of clean diffs that blocked; cost at list price and seconds per review; and how many blocking findings name a file of the change and say what to do (the second is a wording heuristic). How the set was made: the real diffs come from the live journal (reviews that blocked a change, and delivered changes a person later asked to revise), the clean ones from delivered changes never revised, and each planted one is a clean diff with one fault written in. Pass a labelled a real diff from its evidence (the blocking findings, or the approver's request), a planted one from how it was made and a clean one as having none; pass b was a second labeller. For clean and planted diffs pass b was shown nothing but the ticket and the diff. A labeller shown no evidence found almost none of the real faults, so for real diffs pass b was shown the evidence and asked to confirm each fault against the diff and name its file, kind and severity itself. A second round of planted diffs is harder: the ticket never names the fault and the edit looks like the author's own (an unsorted list searched with a binary search, an assertion inside a branch that never runs, a CI step set to continue on error, figures presented as captured with no network). Each was labelled by a second labeller shown only the ticket and the diff. Four of its ten were left out because that labeller called the same fault in the same file a `bug` where pass a said `missed-edge-case` or `ignores-ticket`, so those two kinds still rest mostly on real diffs. No model has scored this set yet, so how hard it is stays unmeasured until a full run. `labelled/DROPPED.md` lists the diffs left out because the passes disagreed. Only 12 of the 19 journal reviews that blocked a change had a diff; the others reviewed a change with nothing in it. The two kinds of labeller are Claude models, so a bias they share with the reviewers is not controlled for.

Per-fault catch counts are in `--json`, so two models can be compared fault by fault. The report also counts the faults every model caught in every review (`faults caught every time`); a set where most faults land there is saturated and cannot tell models apart, so read recall beside it.

Each review is saved as `<data>/bench/review/<definitions commit>/<model>/<item>-<n>.json` with the item's hash. A run starts only the reviews that are missing for that commit and model, up to `--trials` each (default 3), one round of every diff at a time; `--stop-at-usd` starts no further review once the list price spent reaches it. An item edited since a review is reviewed again. Without `--yes` nothing is sent: the command scores what is saved and exits 2 if reviews are missing, so a replay costs nothing. A failed review is void and not saved; one that meets a usage limit or an outage ends the run at once, and three failed reviews in a row end it too, with exit 1.

Re-run the set when `factory/agents/reviewer.md`, the reviewer's model or the workflow changes, and whenever items are added. A review spends the signed-in Claude subscription as `review.journey.ts` does.

## GitLab

A project with `tracker: { kind: "gitlab", repository: "group/subgroup/name" }` works as the GitHub pilot does, with merge requests for pull requests and ticket ids `GL-<issue number>`. The server is `https://git.affinitybridge.com`, or `CONVEYOR_GITLAB_URL` (never read from `factory/`). The token, in `CONVEYOR_GITLAB_TOKEN`, is a project access token, or a group one for several projects, with the `api` scope and the Developer role or above; it is used on the projects of the definitions alone. Only comments by project members with Developer access or above reach an agent's prompt. The labels and what they mean are the table below.

### A shared ticket repository

Several site projects can take their tickets from one GitLab repository, such as a retainer project, so a person files each ticket once:

```ts
tracker: { kind: "gitlab", repository: "sites/alpha", ticketRepository: "affinitybridge/retainers-and-maintenance/retainers-wordpress", assignee: "mlabrecque" },
```

- The ticket's comments, labels, assignment, reactions and pictures go to `ticketRepository`. The copy of the code, the branch and the merge request stay in `repository`. Only comments by members of the ticket repository with Developer access or above reach an agent's prompt.
- A ticket labelled `conveyor:ready` goes to the project whose `repository` its description names on a `Repo:` or `Repository:` line. The key is not case sensitive and may be bold (`**Repo:**`, `**Repo**:`) or start a list item. The value may be an https address, with or without `.git`, a trailing slash or a `/-/tree/main` suffix; an SSH address (`git@host:group/name.git` or `ssh://git@host:2222/group/name.git`); or either inside a Markdown link. Only addresses on the configured GitLab server match.
- A ticket with no such line, a line naming no project that shares the ticket repository, or lines naming two projects gets one comment saying why, and `conveyor:needs-person`. Nothing runs and no model is called. Fix the line and add `conveyor:ready` again. A ticket for a paused project is left alone. The project is chosen when the run starts, so editing the line during a run changes nothing.
- Ticket ids use the site project's `ticketPrefix` and the issue number. The merge request, its commit and revisions name the ticket in full, as `group/name#iid`, so they never link an issue of the code repository.
- When the run starts, `assignee`, if set, becomes the issue's one assignee, replacing any others. Add `In Progress` with `tracking: { labels: { start: { add: ["In Progress"] } } }`.
- Two projects may share a ticket repository, but not a ticket repository and a code repository both: that is a definition error.

## GitHub

`convey serve` polls every GitHub project of the committed definitions every 30 seconds. `factory/projects/pilot.ts` is the pilot. It needs a fine-grained token for the repositories it works on, with read and write access to contents, issues and pull requests, in `CONVEYOR_GITHUB_TOKEN`.

One token serves every GitHub project, and one every GitLab project. A project whose repository the token was not given is asked for once, then not polled: the log and `convey status` say so. Give the token access, then restart the service. On the first poll of a repository the `conveyor:ready` label (or `tracker.label`) is made when there is none.

| The issue | What happens |
| --- | --- |
| labelled `conveyor:ready` (or `tracker.label`) | a run starts; the label becomes `conveyor:running` |
| its run delivered | label `conveyor:review`, a comment with the pull request |
| its run stopped or failed | label `conveyor:needs-person`, a comment with what it stopped on |
| asking for a change under `.github/workflows` that the GitHub App may not push | no run and no model call; label `conveyor:needs-person`, a comment with the words found and the reason |
| closed, or without `conveyor:ready` and `conveyor:running` | the run is cancelled and its container removed; a comment says so |
| labelled `conveyor:ready` again after a run ended | a new run, unless the branch already has an open or merged pull request. After one was closed unmerged the run takes a new branch name (`-2`, `-3`) |

- The change request's title takes the form the ticket asks for, in a line of its body or of a trusted comment such as "Title the pull request `fix: ` and a short summary." The form stands in backticks or double quotes: a start such as `fix: ` goes before the ticket's title, and a whole title is used as it is. Without such a line the project's `tracking.title` decides: its `pattern`, with a type from the ticket's labels or the `fallback`. Without that rule the title is the ticket's own.
- A project's `tracking.labels` adds and removes its own labels at `start`, `review` and `merge`. Of scoped labels such as `stage::building`, Conveyor itself takes off the one it set before, since not every GitLab server replaces them. A cancelled run, or a stopped one whose issue is closed, loses the scoped label of `start`. A label the settings do not name stays, also in the same scope.
- A plan that waits for a person is posted once on its issue (a short summary, the whole plan under a collapsed "For agents"), and the issue is `conveyor:approval` while it waits. The CLI and MCP (`convey gate list`, `convey gate answer`) always answer; the first answer wins. Approving the plan there allows the protected files it lists, as an approval on the ticket does (the CLI prints them, `gate_answer` returns them as `allowed`), except in a project with `protectedOk: "typed"`, where only `allow:` lines typed in `--comment` count.
- A label lets a plan go on without waiting at `approve`: `conveyor:no-plan-review` by default, or `noPlanReviewLabel` in the project file. It counts only when an approver of the project, by the tracker's own id (read from GitHub's issue events or GitLab's resource label events), added it before the plan was ready. Added by anyone else, with no approvers listed, or later, it does nothing and the plan's comment says so once. A decision made after the plan's comment, either way, is told once in a second short comment. The plan is still posted, says it goes on without waiting and how to stop it (`/convey cancel`), and the journal records the approval as given by the label and by whom (`via: "label"`). It never skips a question from the planner (nor the plan after it), a plan that lists a protected file, a protected file found later, or a replan after a rejection; those ask as usual. `conveyor:ready` still starts the run. `convey stats --by approval` shows runs approved by `label`, by the engine because nothing needed a person (`auto`), by a `person` and `none` apart, with merged rate and revisions.
- GitHub refuses a push that changes a file under `.github/workflows` from an app without the `workflows` permission, and Conveyor's app is registered without it. Conveyor reads the installed app's permissions from GitHub each time it matters. While the permission is missing, a ticket whose title or body asks for such a change (by path, or in words such as "CI runs on pushes to develop") starts no run; `convey run` and `run_start` refuse it too. A line that says to leave something alone, or a list under "Out of scope", asks for nothing. Wording can be missed, so a plan that lists such a file is stopped before anyone is asked to approve it and before anything is built: that costs the plan. A personal token is not checked, since GitHub does not say what it may do. `packages/trackers/src/workflow-files.ts` holds the matching.
- Comments can answer it too, from the logins in the project's `approvers` list (`approvers: ["alice"]` in `factory/projects/<project>.ts`; with none, only the CLI and MCP answer). The command is the comment's first line:
  `/convey approve <plan id>` (the id is in the question; an old plan's id approves nothing), `/convey reject <reason>`, `/convey answer <text>`, `/convey cancel`.
- A command counts only when its author's tracker id is an approver's, it was never edited, it is not Conveyor's own comment, it was written while the gate was open and before it expired, and it was not used yet. Used comments are in the journal (`ticket.command`), so a restart applies nothing twice. An approver's comment that answers nothing gets a reply with the commands to use: plain words once per question, a command that is wrong or names an old plan each time. `readCommands` in `packages/trackers` is the reader, for other commands later.
- After delivery, an approver's `/convey revise [text]`, on the issue or on the pull request, starts a revision: the `revise-merge-request` workflow. It is given the ticket, the plan, the pull request's diff, the open review threads of trusted authors (owners, members and collaborators on GitHub; developers and above on GitLab) and the failed checks' names and log tails; everything people or programs wrote is fenced as `<untrusted>` data. It then runs the gates, the review and delivery as a new commit on the same branch, and answers on the issue in a few lines. It never force-pushes: it starts from the branch as it is, a person's commits included, and a person who pushes while it works has their commit kept, with the revision replayed on it. At most 3 revisions per pull request; a later command is refused once, on the pull request, and on the issue too when it was given there.
- A revision always works on the branch together with its base branch. When the base has commits the branch lacks, conflicting or not, the same command first merges the newest one in (`revise-and-merge-base`): the reviser resolves any conflicts, and every gate runs on the two together, so what fails only with the newer base is fixed in the same revision. The base is the one at the moment the revision is made; what lands after that waits for the next. The revision is then a merge commit, also when the merge was all it needed. The change rules except `change-size`, the reviewer's diff and `dependencies: "stop"` look only at the revision's own work: what git merged by itself is not counted, nor is a conflicting file kept as either side had it. A protected file given new text still stops the revision.
- In a revision `change-size` counts the whole pull request: the commits already on its branch and the revision's work, against the newest base, whose own lines do not count. The agents are told what it holds, what is left of the limit, and a command that measures the same way, also when the base was merged in. A revision that takes the pull request over the limit, or makes one that is over it larger, is not pushed, and its answer on the issue gives both sizes. One that a person had already taken over the limit is still revised when the revision makes it no larger, and the answer gives its size. So does the answer when a person's commit takes it over while the revision runs. Merging a newer base with no agent is never stopped by the size.
- When the target branch moves and git merges it cleanly into an open pull request that Conveyor delivered, Conveyor brings the branch up to date by itself, with no agent: `revise-catch-up` merges it, runs the project's gates on the two together and pushes the merge commit. It is tried once for each pair of commits. When the gates fail, nothing is pushed and the issue is told once per commit, with the command. A person's commit that arrives meanwhile is never overwritten: that merge is dropped and the new commit gets its own. A `/convey revise` given meanwhile waits for it, and one with no words, where no review thread is open and no check failed, is answered by the merge alone.
- Catching up is not one of the 3 revisions: neither that merge, nor a `/convey revise` whose branch conflicts with the target branch or failed the gates once merged with it. Such a revision is uncounted once for each pair of commits; asked again for the same two, it counts.
- Conveyor tells the issue once per commit when a delivered pull request has failed checks or conflicts, and offers the command. No agent works unasked.
- The journal records how a delivered pull request ended (`change.outcome`: merged or closed, whether people added commits, revisions used, catching up left out). `convey stats` and the web page show the merged rate: merged against merged and closed unmerged. A delivered run is not an accepted one. Merged and closed are seen while Conveyor polls the open pull request; one decided while it was not running is seen when it starts again.
- Conveyor does not merge unless a project opts in with `merge: { enabled: true, method?: "squash" | "merge" }` (off when absent; squash by default). Then `deliver`, and a revision's delivery, merge the change request only when the run's gates all passed, the change fits its target, and GitHub or GitLab says the request is open, has no conflicts and may be merged; anything else leaves it open, and the step's output says why (`merged`). It merges only into the project's `branch`, never into `main`: `convey validate` refuses `enabled: true` without `branch` or with `branch: "main"`, since release to main stays a person's decision. GitLab merges a request whose pipeline still runs when the pipeline succeeds. It needs branch protection on that branch that lets Conveyor merge (required reviews or checks make the forge refuse, and the request stays open), a GitHub token or app with write access to contents and pull requests, and a GitLab token with the `api` scope and the right to merge into the protected branch. `factory/projects/conveyor.ts` opts in, into `develop`.
- GitHub's review threads need GraphQL, which the stand-in plays but no real server has been tried with; the same is true of GitLab's discussions and pipelines.
- Comments reach the agents only from the repository's owner, members and collaborators. The issue's title and body always do, so label only issues you have read.
- A project's `repo` is a bare copy of the GitHub repository that the poll makes and updates, such as `./.conveyor/mirrors/pilot.git`.
- The token stays in the `serve` process. git gets it through its environment, without this computer's git setup or credential helpers; no run's container sees it.
- Run one polling process per factory: two would start a run each.

## Tickets that wait for other tickets

`convey link CNV-77 --after CNV-76 [--after CNV-78]` makes CNV-77 wait for those tickets; `convey unlink CNV-77 --after CNV-76` takes a link off, and `convey links` prints each open one (`CNV-77 waits for CNV-76`). The MCP tools `ticket_link`, `ticket_unlink` (`{ticket, after: [...]}`) and `ticket_links` do the same. A ticket id names the one project with a GitHub or GitLab tracker that has it, and a ticket may wait for one in another project. The links are kept in the journal; like `gate list`, these commands use the installed service's data folder when neither `--data` nor `CONVEYOR_HOME` is given.

- A new run of a waiting ticket that has not started stays queued, with the reason `waiting for CNV-76, CNV-78`, until no link of its ticket is open. Revisions, catch-ups and runs that had started are not held.
- Refused, with nothing recorded: a ticket that waits for itself, a link that would make a cycle (the error lists it, such as `CNV-76 → CNV-77 → CNV-76`), and a waiting ticket whose newest new run is already delivered. A link already open is not recorded again.
- A run that was held by its links and then released starts from the newest commit of its target branch. When that branch cannot be read, the run is parked for a minute instead of starting from the old commit, which may lack the change it waited for.
- `serve` releases a link at each poll of the waiting ticket's project, recording `link.done`: when the blocker's change request was merged through Conveyor, or when the blocker's ticket is closed. A closed blocker counts as done even with no merge (done by hand, or dropped); then the waiting ticket is told `No longer waiting for CNV-76: it was closed without a Conveyor merge.` A blocker in another project is asked of that project's tracker, even when the project is paused.
- A blocker that no tracker of Conveyor's watches, or that its tracker no longer has, stays blocking. It shows in the waiting project's health (`convey status`) until the link is taken off with `convey unlink`.
- A taken ticket whose run is held is told once for each set of blockers: `Waiting for CNV-76 and CNV-78 before starting.` Its labels are those of any taken ticket.
- A late link, added after the waiting ticket's run started, cancels that run at the next poll, unless the blocker is already merged or closed: then the link is released and the run is left alone. The ticket is told `Cancelled because this ticket now waits for CNV-76. It goes back to waiting; nothing needs doing.`, gets the ready label back, and a new run is made and held. A link older than the run's start, as with a retried run, cancels nothing. `convey link` and `ticket_link` only record the link; when the ticket has a run under way they add `Its run is cancelled at the next poll unless the blocker is already merged or closed.`
- Planning links a ticket taken from a tracker to the tickets that should land first. Its planner is offered the other tickets on their way, with their plans, and names those this one needs, each with why. The run is cancelled, and the ticket is told which tickets and why (`Cancelled because planning found this ticket should wait for CNV-76:`, a line per blocker with its reason) and the command to build it without waiting. It goes back to waiting and is planned again from the merged code once they land. `convey unlink CNV-77 --after CNV-76` (or `ticket_unlink`) overrides this, and a pair that was unlinked is never offered to the planner or linked again.

## The browser step

A project with a `browser` setting shows what a change looks like. Its workflow is `ticket-to-merge-request-browser` (and `revise-merge-request-browser`, `revise-and-merge-base-browser` for `/convey revise`): the standard flow with a `browser` step between `verify` and `review`, and again after the `review` loop, so that the pictures are always of the delivered code: when the review changed nothing, the later look reuses the first one, and only a rework makes a new one. The planner, refiner and replanner prompts ask every project for `points` and `pages`; a project with no `browser` setting ignores them and keeps the standard workflows.

- The planner may add `points` (what a person should be able to do or see, shown in the plan comment) and up to 4 `pages` (address below the app, a name, and whether the test sign-in is needed). The implementer may correct `pages`, never `points`.
- Settings, in the project file: `start` (the app's command, run from the repository root), `prepare` (commands before it, no network), `port`, `ready` (an address that answers once it is up), `startTimeout`, `signIn` (`at`, a `file` such as `.env.e2e` with the values, `fields`, `submit`), `visible` (paths that show on a page; a change to none of them is not looked at), `image` (the Playwright image **by digest**, with `playwright` the version the lockfile holds at the base and the new commit; `conveyorPlaywright: true` for a project with no Playwright of its own, such as Seymour, which is then not compared with a lockfile), `offline` (texts a page shows when an outside service was down), `optionalHosts` (outside hosts a page asks for without needing them, such as a font host: a failed request to one is not an offline state).
- The app runs in a run container as gates do, with no network. The browser is a container of its own that shares that container's network and nothing else: every capability dropped, read-only, no project file and no sign-in. It is built once from the pinned image plus the matching `playwright` npm package (`conveyor/browser:<hash>`). If that container can reach the internet, the step ends as not verified and nothing is shown. The old version is a second workspace on the base commit with the same setup and package cache; one app runs at a time.
- Afterwards the run's workspace is put back, so that a gate that runs later judges the change as the first one did. Tracked files return to the commit, an ignored file or folder the app made (a `.env` from `prepare`) is removed, and an ignored file it changed gets its old content. A folder that is ignored as a whole and was there before, such as `target/` or `node_modules/`, is left as it is.
- Each page is photographed in full at 1280 and 390 px with animations and the Next.js dev overlay off, then cropped to the first difference. Identical pairs read "No visible difference". Conveyor checks every file is a PNG within 8 MiB, puts it where the forge keeps pictures (below), and adds a short "Before and after" section to the merge request: the first page's desktop pair open, the phone pair folded, the rest under For agents.
- Where the pictures go. GitLab: the project's uploads. GitHub: GitHub documents its image upload only for a person's OAuth or classic token, and Conveyor signs in as an app, so a picture is a file `pictures/<hash of its bytes>.png` on the branch `conveyor-evidence`. Its first commit has no parent, so it shares no history with the code and can never be merged; every commit says `[skip ci]`; nothing is ever forced. The pull request links each picture by commit (`.../blob/<commit>/pictures/<hash>.png?raw=true`), so a link keeps showing what it showed. The same bytes are written once, so a delivery or revision tried again pushes nothing twice. Only a checked PNG is written, and a project should seed only demo content for its pictures: on a public repository everyone can open them, on a private one only people with access can. Seymour (`factory/projects/seymour.ts`) migrates a fresh database and runs its default seeder for each version, has ticket checks used once (`unmet: "open"`), and has no project tests, since it has no browser tests.
- Cases: nothing visible changed, or visible files changed but no page was named, each give one line and no pictures; an outside service offline is said under the picture; an old version that does not start gives pictures of the new one alone; neither starting is "not verified" and the change is delivered with one line. Only a new version that does not start goes to the `fixer`, up to 2 rounds, then `needs_person`, after the first look and after the look that follows a rework alike. A fault of the browser itself (a Docker error, its own 10 minutes) is not that: the step ends as not verified, with the reason. The step ends as not verified after 20 minutes in all, making the old version and building the browser image included, inside its 25-minute limit, and the uploads of a delivery share 90 seconds, so that a missing picture never costs the merge request.
- Project tests (`tests`: `run` and a JUnit `report`): after the pictures, on the same app start, the command runs in the app container with `E2E_BASE_URL` and `PW_TEST_CONNECT_WS_ENDPOINT` set; the browser is a Playwright server in a second confined container on that network. It runs on the old and the new version, judged as a gate is (test by test against the old version), and what failed is run again on a fresh app: a different answer is unstable and charged to no one. A test that fails both times and passed before goes to the `fixer` and, after 2 rounds, stops the run. A test that lost its browser is not a failure: that is read from the browser container (it stopped, or was refused a process or memory) and from a connection that could not be made. It is run again, up to 3 runs in all, never charged, and named as not judged when no run could tell. When the old version's report could not be read, nothing is charged.
- Ticket checks: after the first look, a `checker` agent (fresh session, 10 minutes at most) is given the ticket, the plan's points, the diff, and the browser step's findings, including a measured list of text that newly overlaps other text, pages that newly scroll sideways and each page's accessibility text with its links on both versions (capped, as data), and is shown the before and after pictures themselves; never the implementer's notes. It returns Playwright checks in TypeScript or plain JavaScript (only `@playwright/test` may be imported; a name over 40 characters is cut to fit), each with the number of the one approved point it tests and whether it thinks that point already held, and any visual faults it sees. The checks live in the journal and an artifact, never in the working copy, and reach the browser container on its stdin, so no other agent can edit them. The `checks` step runs each in a process of its own on both versions; a failure is run again on a fresh app, and a different answer is "unstable". What did not run is not a failure: a failed sign-in, a lost browser or a stopped run gives "Could not check", with no agent and no fix round.
- The second look: a check that fails twice, or that does not run as a test, goes to a `judge` agent (one fresh read-only session for all of them, 5 minutes at most). It is given the ticket, the points, the diff, the pictures, each such check, and both versions' messages and page text; never the implementer's or the fixer's notes. For each it says the page is wrong, the check is wrong (with a corrected check) or it cannot tell, in one sentence. A corrected check passes the same safety rules, once only, and runs on both versions: it counts if it passes on the new one and, unless the point was already true, fails on the old one. Both texts are kept in the run's artifacts. Only a page confirmed wrong is a failure. So is a check that passed and fails after a fix or a rework, which needs no second look.
- Results are by approved point, and by check name where the plan approved none: **met** (by this change), **already true** before it, **not met**, or **could not check** (no check, an unstable one, a run or a second look that did not finish, a checker that failed). Several checks on one point: the worst counts, in the order not met, could not check, met, already true. A checker or second look that fails never loses the run; a usage limit still pauses it.
- Only confirmed failures go to the `fixer`, with the visual faults the checker named (once), up to 2 rounds. A fix that changes no file gets no second round. The checks run again after a review's rework only when the rework changed the code. `ticketChecks: "evidence"` (default) uses them once, kept in the run's artifacts; `"keep"` is a setting only for now. `unmet` applies to "Not met" alone: `"open"` (default) delivers with it, `"stop"` ends the run needing a person, with the reason in the ticket comment; "Could not check" is delivered either way. The merge request has one line of counts, such as "Ticket points: 4 of 4 met (3 by this change, 1 already true before).", then "Not met" and "Could not check", each point with its reason, above the pictures; the rest, corrected checks included, is under For agents.
- `/convey revise` posts fresh pictures in its comment, compared with the target branch as the revision merged it. Replay calls no model.

## Site projects

A project can be a website whose security updates Conveyor runs. Its `site` setting, in the project file:

- `cms`: `"wordpress"` (no multisite) or `"drupal"` (managed by Composer only; no major core upgrades). See [Drupal sites](#drupal-sites).
- `docroot`: the site's folder inside the repository, such as `"."` or `"web"`.
- `tablePrefix`: the database table prefix, `wp_` when not set (none for Drupal).
- `snapshot`: an absolute folder, `$XDG_DATA_HOME/conveyor-snapshots/<project id>/` when not set (`~/.local/share` when `XDG_DATA_HOME` is unset), read from the environment of the Conveyor process.

A snapshot folder, on the Conveyor computer, holds `db.sql.gz`, a gzipped SQL dump of the site's database that is not empty, and `files/`, the contents of `wp-content/uploads` (`sites/default/files` for Drupal). A separate process puts it in place; Conveyor only ever reads it. The pages to look at are listed in `.claude/ab-screenshot.json`, read at the run's base commit: `{"pages": [{"name": "00-home", "path": "/"}]}`. Other keys are ignored.

A workflow's `preflight` step (`preflight()` in TypeScript, `kind: preflight` in YAML) checks, before anything costs money: the project has `site` settings; the snapshot folder exists; `db.sql.gz` is there, a file and not empty; `files/` is there and a folder; the page list is there, is JSON and its `pages` is a list that is not empty; each page has a `name` and a `path` starting with `/`; names are safe as file names (a letter or digit first, then letters, digits, `.`, `_` or `-`, no `..`, at most 100) and none is used twice. Every failure is listed at once, in the step's result and the run's reason, and the run ends `needs_person`. A missing snapshot or list never falls back to empty data or to pages found some other way.

A workflow's `site` step (`site()` in TypeScript, `kind: site` in YAML) gives the run a working copy of the site before any update, so that pictures show what visitors see. It needs an environment with `site` settings, such as `factory/environments/wordpress.ts`: PHP 8.4 with nginx and php-fpm, wp-cli, Composer and a MariaDB 10.11 service, in plain containers. A project that needs other versions gets an environment file of its own. Setup runs `composer install` for a Composer-managed site, with plugins and install scripts on, reaching only the environment's egress hosts (Packagist, wpackagist.org, downloads.wordpress.org and GitHub). The step:

- writes the run's own `<docroot>/wp-config.php` (the project's table prefix, the environment's database, fresh keys, `WP_HOME` `http://localhost:8080`), never production's;
- streams `db.sql.gz` into an emptied database and `files/` into `wp-content/uploads`;
- rewrites the stored site address, both its `http` and `https` forms, to `http://localhost:8080` with `wp search-replace --precise` in every table of the prefix, serialized values included (`guid` is left as it is);
- starts the web server; the site answers at `http://localhost:8080` inside the run, and again after every container restart, checkpoints included.

WP cron is off (`DISABLE_WP_CRON`) and outgoing mail is dropped (`wp_mail()` returns true and sends nothing; PHP's `sendmail_path` is `/bin/true`), in this and every later step. `<docroot>/wp-config.php`, `wp-content/uploads/` and `wp-content/cache/` are in the run's `.git/info/exclude`: no checkpoint commit and no package cache holds them, and the clean-up of a resumed run leaves them. The database service is `keep: true`: it is not put back before gates, so the loaded and later updated database stays as it is across steps. A resumed or retried run loads the snapshot again and starts from there. Conveyor puts no database rows or uploaded files into a prompt: the step hands on only `{ url }`, and its errors name only the phase that failed and its exit code. Agents in the container can still read the database themselves. The Docker journey `packages/sandbox/test/wordpress.journey.ts` (`npm run test:sandbox`, with a small made-up snapshot) checks all this on real Docker; run it by hand, since a run cannot.

A workflow's `site-update` step (`siteUpdate()` in TypeScript, `kind: site-update` in YAML) comes after a `site` step and applies the site's pending updates with the network open, as an open `command` step does, so only a shared workflow in `factory/workflows/` may hold one. Cron stays off and mail stays dropped; webhooks and other calls a plugin makes while the network is open are an accepted risk. The step:

- runs `composer install` with plugins and scripts on, when the repository has a `composer.json`;
- updates core and every plugin that no package in `composer.lock` installs with `wp core update` and `wp plugin update`, major versions included;
- updates Composer-managed core and plugins with `composer update … -W`, within `composer.json`. A package `composer audit` still advises gets its constraint raised to the newest stable version of its installed major (`composer require pkg:^x.y.z`, listed in `raised`); one that needs a new major stays pending;
- runs `wp core update-db`, and updates core and plugin translations, which are kept in the tree but never counted;
- removes untracked files that lie in no folder holding a tracked file (the root and the docroot aside); uploads, caches and `wp-config.php` never enter the tree;
- then checks again, on its own: a fresh read of what WordPress offers, `composer update --dry-run`, `composer audit` and `composer outdated --direct`.

Its result lists `updated` (name, kind, old and new version, `wp` or `composer`), `raised`, `databaseUpgrades`, `failed` (each with its output: a failure never stops the rest), `pending` (still offered, cannot be downloaded such as an unlicensed premium plugin, an update within constraints not applied, or a security fix that needs a new major), `availableNotApplied` (newer versions outside the constraints, not pending), `unchecked` (plugins whose update source is not wordpress.org and that report no update: "could not be checked for updates", not a failure), `skippedThemes` (theme updates are never applied or counted) and `hosts`. What WordPress offers is read without download URLs, which can hold a license key: only whether an update can be downloaded. Everything the step keeps, its log, outputs and errors, has URL query strings and `user:password@` removed; a key placed in a URL's path is not caught. Site projects never use the engine's dependency stage, on resume either: this step installs. Check it on real Docker by hand with `npm run test:sandbox` and a site with a premium plugin; the wp-cli and Composer outputs in its tests are made up.

A shared workflow delivers such an update as vendor files with `vendor: { result, risk }` (in TypeScript, `workflow(id, { …, vendor })`): `result` names its `site-update` step and `risk` its risk-report step, and every `deliver` step lists both in its `in`. Only a shared workflow in `factory/workflows/` may hold it, and it has no `plan` step. Its change rules are `protected-path`, `change-size`, `deleted-test` and `binary-or-large` off, and `secret` warns only, whatever the project sets; code workflows keep the project's rules. It is delivered as one commit, and the change request's description lists each update with its old and new version and its risk (low, medium or high) and reason, or "risk not assessed"; the highest risk; raised constraints; the database upgrades, each ok or failed, with the warning that reverting the files does not undo a database upgrade; failures; pending items; items outside the constraints; and secret warnings, with the unchecked plugins, skipped themes and gate results for agents. The risk report is `{ items: [{ name, risk: low | medium | high, reason }] }`, one item per update name. Its change requests take no `/convey revise` and no automatic catch-up, and get no notices that offer them.

A workflow's `site-check` step (`siteCheck()` in TypeScript, `kind: site-check` in YAML) comes after a `site` step and opens the network, so only a shared workflow may hold one. On a site with `composer.json` it first runs `composer install --no-interaction`: core and plugins that Composer installs are not in the repository, so without it the check fails or the pictures show a different site. The install updates nothing; if it fails, or changes a tracked file, the step fails and the run needs a person. It then lists what is offered, read as the `site-update` step's second check reads it: `{ installed, offered, unchecked, skippedThemes, nothing }`, where `nothing` is true when nothing is offered. Skipped themes and versions outside the constraints are never offered.

A workflow's `site-verdict` step (`siteVerdict()` in TypeScript, `kind: site-verdict` in YAML) passes or fails a site update. It reads the newest `site-update` result, the newest capture with `compare`, and the agent whose `pictures` names that capture. A page fails when it differs and the judge said `material` or `cannot-judge`, or gave no verdict for it; every item still `pending` fails the run. Its result is `{ passed, pages: [{ name, reason }], pending: [{ name, version, offered, reason }] }`, and a fail ends the run `needs_person`.

### The security update

The shared workflow `security-update` (`factory/workflows/security-update.yaml`) runs the whole routine: `preflight`, `site` (the copy), `site-check` (install and check), a baseline `capture`, `site-update`, the `site-repairer` agent and a recheck when the update failed to apply, a second `capture` compared with the baseline, the `site-judge` agent, `site-verdict`, the `risk-rater` agent and `deliver`. It has no plan, approval or gate step.

- The `site-judge` agent has no tools and no network. It sees each differing pair's reasons and both pictures of every part of it; identical pairs need no model call, and when none differs it is not called. Changing content, such as dates or rotating items, is not material; a missing block, a broken layout, error text or a changed status is. A page it cannot judge, such as one whose picture could not be attached, is a fail.
- Pass needs both: no materially different page, and nothing pending in the second check. Skipped themes and versions outside the constraints do not count.
- The `risk-rater` agent reads the changed files in the workspace and rates each update `low`, `medium` or `high` with a reason; the merge request's description shows them.
- On a pass, one merge request is opened and the ticket gets `conveyor:review`.
- On a fail, nothing is pushed and no branch is made. The ticket gets `conveyor:needs-person` and a comment with the reason for each failing page and each pending item. A failed install ends the same way, with no pictures, and the comment names the install.
- With nothing to update, the run ends delivered after the check: no pictures, no model call and no merge request. The ticket gets `conveyor:review` and the comment "Nothing to update: WordPress core and plugins are current. No merge request was opened." The install still runs before the check.

- Pass or fail, the ticket's end comment holds the proof: the verdict and its reasons, every page with its result, before and after pictures of each differing page (uploaded to the ticket's GitLab project), the updates applied, database upgrades, pending items, items outside the constraints, items that could not be checked, and the hosts that did not load. A picture that fails to upload is named and the verdict stands; a comment too long for one note goes on in further comments, "Continued (2 of 3)" and so on; reporting the same run again posts nothing twice.

When the update fails to apply through Composer (a dependency conflict, or a patch that no longer applies), the `site-repairer` agent tries once to fix it, on the site copy with the network open; the copy holds production data, cron stays off and mail stays dropped. It may rebase a patch, remove one only when its fix is in the new version, and change a constraint only to resolve the conflict, never to a new major. It never removes or downgrades a plugin, edits plugin code by hand or updates a theme. The recheck then installs, upgrades the database and checks what is pending again; anything still failing, or a broken rule, is pending, so the run fails as usual. Every patch rebased or removed and every constraint changed is listed with why in the ticket's comment and the merge request. Other failed updates, such as a download that needs a licence, are not repaired, and the project's gates do not run.

### Drupal sites

A project with `cms: "drupal"` runs the same steps and the same `security-update` workflow; only a site with a `composer.json` and `drupal/core` in its `composer.lock` is supported, and anything else fails the check with that message. Its environment is `factory/environments/drupal.ts`: PHP 8.4 with php-fpm (gd, pdo_mysql, zip, intl, opcache), nginx on port 8080 with Drupal's front-controller rules, Composer, a `drush` that runs the site's own `vendor/bin/drush`, and a MariaDB 10.11 service; its egress is Packagist, packages.drupal.org, ftp/updates/www.drupal.org, git.drupalcode.org and GitHub.

- The `site` step writes the run's own `<docroot>/sites/default/settings.php`: the environment's database with the table prefix, a fresh `hash_salt`, the `config_sync_directory` of the tracked settings.php (when it is a plain path), `trusted_host_patterns` for localhost, and no production `settings.local.php`. Outgoing mail is collected, never sent (`test_mail_collector`, and `sendmail_path` is `/bin/true`), and automatic cron is off. `files/` goes into `sites/default/files`. Drupal keeps no base address in its database, so nothing is rewritten: the site answers at the same `http://localhost:8080`. `sites/default/settings.php` and `sites/default/files/` are in `.git/info/exclude`.
- The `site-update` step runs `composer install`; exports the configuration once with `drush config:export -y` and sets its file hashes aside (a site with no config directory skips this); runs `composer update … -W` for core (`drupal/core*`), modules, themes and profiles within the constraints, so core minor and patch releases and themes are updated; raises a constraint for a security fix only within the same major, as for WordPress; then `drush updatedb -y` (listed as `drupal` in `databaseUpgrades`), `drush config:export -y` again and `drush cache:rebuild`. Of the exported configuration only what the updates changed, added or removed is kept and listed in `configChanges` (and in the merge request); a file the same as in the first export goes back to the commit's, so drift already in production's database is not committed.
- Pending, in the check and after the update: a newer version the constraints allow, an advisory `composer audit` still reports, or a database update `drush updatedb:status` lists. Newer versions outside the constraints are only reported in `availableNotApplied`. Nothing is skipped or unchecked. With nothing to update the comment reads "Nothing to update: Drupal core, modules and themes are current."
- A failed Composer update, such as a patch that no longer applies, goes to the `site-repairer` agent. Its recheck runs `composer install`, `drush updatedb -y`, the config export and filter again, and the cache rebuild; a repair that edits a file under the docroot's `core/`, `modules/`, `themes/` or `profiles/` by hand stays pending.

The drush and Composer outputs in its tests are made up; try a real Drupal retainer site before relying on it.

### Adding a site

1. Give the project file `site` settings (see above), with the repository holding the site's tracked files, and its `composer.json` and `composer.lock` when Composer installs core or plugins.
2. Put the snapshot folder in place: `db.sql.gz` and `files/`, at `site.snapshot` or the default folder.
3. Commit `.claude/ab-screenshot.json` to the site's repository, listing the pages to compare.
4. Point the project's `environment` at one with `site` settings, such as `factory/environments/wordpress.ts`.
5. Offer `security-update` in the project's workflows, as its `workflow` or under a label, and check with `convey validate`.

A workspace can also capture a site (`Workspace.capture`): every page of `.claude/ab-screenshot.json` as it stood at the base commit, with no limit on their number, taken from the site copy already running at `http://localhost:8080`. It uses Conveyor's own pinned Playwright 1.59.1 image; a site project names none. Its view is its own, labelled "full page, 1440 px wide", apart from the browser step's views and its 4-page limit. The browser has no outside network: every request to another host is refused and the hosts asked for are listed for each page. Animations are off, and each page is visited once to warm caches before its picture. A page taller than 4000 px is stored as several pictures of at most 4000 px each. A 404 or 500 answer is a recorded status, since a list may include a 404 page on purpose; no response or a timeout is a page that failed to load. Visible PHP errors are lines of the page text with "Fatal error", "Parse error", a "Warning:" naming a file and line ("in <file> on line <n>"), or WordPress's "There has been a critical error on this website". Neither the app nor the tree is touched. A workflow step that uses it, and comparing two captures, come later. The Docker journey `packages/sandbox/test/capture.journey.ts` checks it on real Docker (`npm run test:sandbox`).

## Running as a service

`convey service` runs `convey serve` as a systemd user unit on Linux. It needs no administrator rights, and restarts on failure. It starts at boot where lingering is on for the user (`loginctl enable-linger`, once).

Installing the service under its default name also writes `~/.local/bin/convey`, which runs the copy the service runs, from any folder; it follows upgrades and rollbacks, and `service uninstall` removes it. A file of that name that an install did not write is left as it is.

The service under its default name also writes the `writing-tickets` skill of the version it runs (from `skills/writing-tickets/`) into `~/.agents/skills/writing-tickets/` at each start, and when `~/.claude` exists and `~/.claude/skills/writing-tickets` does not, links that path to it so Claude Code finds it. A marker file (`.written-by-conveyor`) says the folder is Conveyor's; only `SKILL.md`, `GITHUB.md`, `GITLAB.md` and the marker are replaced, so edits to those three are lost at the next start, and other files there are kept. A folder without the marker, or a link, is left as it is, with one line in `service logs`, and no `~/.claude` link is made. A skill that cannot be written is logged and does not stop the service. `service uninstall` removes what Conveyor wrote, and the `~/.claude` link when it points at that folder. A rollback to a version without the skill leaves the newest copy in place. To take it over from your own copy, move your folder aside and restart the service (`systemctl --user restart conveyor.service`). Without the service, copy `skills/writing-tickets/` to `~/.agents/skills/` (or `~/.claude/skills/`) by hand.

```sh
printf '%s' "$TOKEN" | npm run convey -- service credential github-token   # also gitlab-token, mcp-token, claude-oauth-token, anthropic-api-key
npm run convey -- service install [--name conveyor] [--commit <c>] [--source <checkout>] [--data <dir>] [--force] [--move-existing] [--no-start] [--port <n>] [--allow-host <name|none>] [--concurrency <n>]
npm run convey -- service upgrade [--to <commit>] [--source <checkout>] [--allow-host <name|none>] [--concurrency <n>]
npm run convey -- service rollback
npm run convey -- service status
npm run convey -- service logs [--follow]
npm run convey -- service uninstall [--purge-credentials]
npm run convey -- status    # holder of the lock, last poll per project, last error, queue, disk used
```

- The service's data (journal, mirrors, cache, runs, backups) is in `$XDG_DATA_HOME/conveyor/<name>` (default `~/.local/share/conveyor/<name>`), outside every checkout. `install` refuses a data folder inside a git worktree unless `--force`, and `--move-existing` moves the checkout's `.conveyor` there (never over a journal). A project's `repo: "./.conveyor/mirrors/x.git"` means `mirrors/x.git` in that data folder, so existing project files keep working.
- `install` copies Conveyor at `--commit` of `--source` (default: the checkout it runs from) to `<data>/versions/<commit>`. Without `--commit`, a main checkout gives its `main` branch (its HEAD when there is none), whatever is checked out, and a linked worktree gives that worktree's HEAD. Work merges into `develop`, and `main` moves only by a release. `install` installs its packages (`npm ci --omit=dev`) and validates its definitions. The unit runs that copy, so removing the checkout, or committing in it, changes nothing until `service upgrade`.
- The service's definitions (projects, environments, agents, workflows, MCP servers) are in `<data>/factory`, a plain factory folder ([A plain factory folder](#a-plain-factory-folder)) outside every checkout, so an upgrade never drops a project. Edit them there; `service status` and `convey status` name the folder (`factory: ...`). It is filled once, at the first start of a version that uses it: from the factory the service ran before (after an upgrade, the previous version's copy), or on a fresh install from the factory shipped with that version. `projects/`, `environments/`, `agents/`, `workflows/` and the `mcp*` files are copied, not `bench/`. A first start that fails, or is stopped within its first minute, leaves no folder behind, so the next start fills it again. After that the folder is never overwritten or merged into: workflows and agents a newer version ships are copied across by hand. An upgrade started by an older installed `convey` works the same way: the unit still names the version's copy with `--factory`, which the service takes to mean `<data>/factory`, and it holds that copy's lock too, so the old health check and `status` find it.
- Edits to a plain factory folder the service runs from apply within one poll (30 seconds), with no commit, release or restart: a project added is polled, also when none was watched at start, and warned about when it has no sign-in; a removed project is no longer polled at all, its open pull requests and approvals included, drops out of `convey status`, and its runs stay in the journal. Runs under way keep the definitions they started with. Each version that validates is saved in `<data>/factories/` and named in `<data>/factory-last-good`. When one file does not validate, or the folder is missing or empty, the whole folder falls back to that last good version, also after a restart; the intake, the web page, MCP and Ask all use it, and `convey status` and the page's health line say what is wrong. With none saved, the service does not start. A folder with no projects is valid. `convey validate` and the MCP tool `definitions_validate` read the files as they are now. A factory kept in git is read at each poll as before.
- `--factory <dir>` on `install` names another factory, used as it is and never copied; later `install`s without `--factory` keep it. A `--factory` inside `<data>/versions/` means none.
- Relative `repo` and local tracker paths in the filled folder resolve against the copy it was filled from, as they did before (`<data>/factory/.relative-to` holds that folder), so they name the same files after that copy is pruned; `./.conveyor/mirrors/` still means the data folder's mirrors. A path that pointed inside the copy itself, such as the sample project's `./.conveyor/example`, goes with the copy: make it absolute.
- `convey project setup` and `project check` without `--factory`, `--data` or `CONVEYOR_HOME` act on the installed service's folder (a factory it was installed with `--factory` when there is one) and its data, and say so on stderr. `validate` and `run` keep the current directory.
- Runs under way keep the definitions they started with; a changed folder is read at the service's next start.
- `upgrade [--to <commit>]` makes and validates the new copy (a copy that does not validate is refused, the service untouched; a version that uses `<data>/factory` is validated against that folder, or before it exists against what it would be filled from), stops the service (steps under way finish within `--stop-seconds` or are left at their checkpoint), backs up the journal to `<data>/backups/`, switches, and waits until the new process holds the factory's lock and stays up. If it does not, it starts the previous version again by itself and exits 1. The last two versions are kept; `rollback` switches to the previous one the same way and never changes `<data>/factory`: a previous version that can read plain folders is first validated against it and refused when it cannot load it; one that reads plain folders but predates `<data>/factory` is pointed at it; an older one runs on its own copy's `factory/` again, without the edits made in `<data>/factory` since. Runs waiting for a person are in the journal and are untouched. A new version that changes the journal's format cannot be undone by going back: restore the backup then.
- The service listens on port 4680. For a second service on one computer, give `install --port <n>`, or `--port 0` for a free port at each start (`service logs` shows it). Like `--stop-seconds`, it goes into the unit each time a command writes it: give it again to `upgrade`, `rollback` and `service credential`.
- `--allow-host <name>` on `install` or `upgrade` lets the web page answer to one more host name ([Another host name](#another-host-name)). It is kept in `<data>/service.json`, so later commands keep it without the option; `--allow-host none` takes it away. `upgrade --allow-host` with no newer commit restarts the service with the new setting.
- `--concurrency <n>` on `install` or `upgrade` sets how many runs go at once (default 2). Like `--allow-host`, it is kept in `<data>/service.json`, so later commands keep it without the option. `upgrade --concurrency` with no newer commit restarts the service with the new number. `convey status` shows it.
- The unit's `PATH` never comes from the shell that runs the command. A first `install` writes Node's folder and the `PATH` of the systemd user manager; after that every command keeps the unit's `Environment=PATH=` line, so you can edit it. `service uninstall` and `install` write it afresh.
- `replay <run>` without `--definitions` or `--dirty` compares a run with its own recorded definitions. A run recorded before Conveyor gave agents the allowed protected files replays as the same. If such a replay still differs, Conveyor itself has changed: the answer says that the version that recorded the run is needed, and names the commit its definitions came from.
- `stats`, `replay`, `gate list`, `link`, `unlink`, `links` and `status` read the installed service's data folder when neither `--data` nor `CONVEYOR_HOME` is given (`--name` for a service not called `conveyor`). All but `status` name the folder on stderr. Commands that start, change or remove runs (`run`, `gate answer`, `retry`, `cancel`, `clean`) use the checkout's `.conveyor`: give them `--data` to act on the service's runs. A service installed with its own `--data` is not found this way: name that folder.
- `convey status` names the running commit and its factory, and says when the source has a newer one.
- A credential is read from stdin and encrypted with `systemd-creds --user` to `~/.config/conveyor/<name>/credentials/<credential>.cred`. The unit names those files in `LoadCredentialEncrypted=` and the service reads them from its credentials directory. A token is never in the unit, its environment, a command line or a log. `CONVEYOR_GITHUB_TOKEN` and the other variables keep working for development, and win over a file.
- One process serves a factory, and one a data folder: a second `convey serve` on either is refused and names the holder's pid. The factory's lock lives under `$XDG_RUNTIME_DIR`, keyed by the factory's real path; the data folder's is `<data>/serve.lock`. A killed holder's lock is taken over.
- On SIGTERM the service starts no step, lets steps under way finish for `--stop-seconds` (default 60), abandons the rest (they run again from their last checkpoint), removes its containers and exits 0. At start it resumes every run that has not ended, from a tracker, MCP or `convey run`, except a tracker run whose token it does not have.
- A project whose poll fails twice in a row is asked less often (the interval doubled each time, to 30 minutes). Its last error and failure count show in `convey status` and in the line under the web page's title.
- `convey clean` and a daily pass remove, for runs that have ended, the workspace and logs after `--workspaces` (default 14d), all of the run's files after `--artifacts` (default 90d), and Docker images Conveyor built (labelled `conveyor.owned=1`) after `--images` (default 30d) unless an unfinished run uses them. The journal and a waiting run's files are never removed. Images built before this label existed are not touched.
- Before the first start of a different Conveyor version, the journal is copied to `<data>/backups/`.
- `convey tickets migrate` gives runs made before projects had their own ticket prefix (`GH-n`, `GL-n`) their project's prefix: `GH-85` of project `seymour` becomes `SYM-85`. The new id goes by the run's project, since several projects share a forge; a run whose project no longer exists is left as it is. Without `--apply` it only prints the plan per project. `--apply` copies the journal to `<data>/backups/` first, then appends a `run.renamed` event per run, keeping the old id as an alias, so nothing recorded is rewritten; running it again changes nothing. It takes the factory's lock, so stop the service first (and let no `convey run` be under way). `--rollback --apply` gives the runs their old ids back. For a full restore, stop the service and copy the backup over `<data>/journal.sqlite`. The old ids keep finding the runs in Ask and the MCP server's ask tools, and on the web page (`#/runs/GH-85` shows that ticket's newest run). Comments, branches and pull requests already posted keep the old id. An older Conveyor ignores `run.renamed` and shows the old ids.
- `npm run test:service` installs a unit under a scratch name with fake credentials and a free port, kills it, and removes it again.

## Web page

`convey serve` serves a web page with four tabs:

- **Now** (`#/now`, the first page): the tickets in progress across all projects, each at its step along one line (In line, Plan, Your answer, Build, Check, Review, Pull request), with how long it has been there and the usual time at each step. Orange stops wait for a person; the link under a ticket goes to the issue or change request on GitHub or GitLab, where you approve, answer, review and merge. A waiting plan can also be [approved here](#approving-a-plan-on-the-page). A ticket is in progress from when Conveyor takes it until its change request is merged or closed. A stopped ticket stays until it is started again or its issue is closed, and a cancelled one leaves. A stopped card shows what happened and a possible fix, the same words as the ticket comment; a stopped revision shows its own. A card that waits on other tickets lists them under After, each with its state, and a card others wait on says how many. On a narrow window the line runs top to bottom. Choose a project by the heading, or All projects (the first choice), to show only its tickets on the cards and the belt; the browser remembers the choice, and a line then counts the tickets in other projects that need you. The page reads `GET /api/now`.
- **Workflows** (`#/workflows`): one card per workflow the projects use, its steps in order as stops on a line, who does each (an agent, a person or Conveyor), how often a failure sends it back, and a summary worked out from its steps; only a custom workflow names its project. Choose a step to see what it does and what happens when it fails. Each card opens the workflow's own page (`#/workflows/<slug>`, or `#/workflows/<project>/<slug>` for a custom one) with a flow chart in two views: "Main line", the steps with their loop-backs, and "Full state machine", every step and move from start to delivered or "needs a person". Choose a box to read about that step and where its arrows go. The page reads `GET /api/workflows`, whose `chart` gives each workflow's grid and moves.
- **Metrics** (`#/metrics`): first choose a project or All projects; the browser remembers the choice. Then the metrics, with two definitions commits side by side. The results chart counts the runs of each outcome; click one for its tickets, which start open for failed, cancelled and stuck runs. The time and cost charts start with the newest 15 runs.
- **Event Log** (`#/events`): a row of days with their runs and outcomes, and the chosen day's runs as bars on a timeline, one lane per ticket under its project, split into working, waiting for a person, and queued. Open a ticket for each run's reason, cost, times and link; a failed or needs-person run shows what happened and a possible fix in place of its raw reason. Filter by project. Times are the browser's own. `#/runs` goes here, and `#/runs/<id>` draws one run's step graph with its live position; a stopped run's page shows what happened and a possible fix above the recorded reason.

It listens on 127.0.0.1 only, opens the journal read-only and loads nothing from outside. Anyone who can reach that port on this computer can read it, and ask questions that use the subscription ([Ask](#ask)). Apart from [approving a waiting plan](#approving-a-plan-on-the-page), nothing on the page changes a run.

### Another host name

The page refuses every request not made to `127.0.0.1` or `localhost`. To open it through a proxy on the same computer that ends TLS, such as Tailscale Serve, name the host:

```sh
npm run convey -- serve --allow-host machine.example.ts.net             # or CONVEYOR_ALLOW_HOST=machine.example.ts.net
npm run convey -- service upgrade --allow-host machine.example.ts.net   # for an installed service; later upgrades keep it
tailscale serve --bg --https=4680 http://127.0.0.1:4680                  # then https://machine.example.ts.net:4680
```

Give one full name, without scheme, port or path. Conveyor still listens on 127.0.0.1 only. The page and its Ask panel answer to that name on any port, and questions are taken only from its own `https://` page. Every other name and origin stays refused, and `/mcp` keeps to loopback names. Everyone who can reach the name can read the runs and ask questions, so keep it to people you trust. The name must reach the service unchanged in the `Host` header, port included, as Tailscale Serve sends it.

### Approving a plan on the page

A waiting plan on **Now** has an Approve button for a person the project lists. Name them in the project file, each Tailscale login with the approver it is:

```ts
approvers: ["octocat"],
pageApprovers: { "octocat@github": "octocat" },
```

The button appears, and works, only when the page is opened through Tailscale Serve's https proxy at the [configured host name](#another-host-name). Conveyor takes who is asking from the `Tailscale-User-Login` header that Serve adds, and only from a connection that Tailscale's daemon opened: the daemon must run as root, and the system must be Linux. A header written by any other program on the computer is ignored. Requests to `127.0.0.1`, from another origin, from a tagged device or through Funnel approve nothing. Do not put the port behind a TCP forward, which passes a client's own headers on.

Approving allows the protected files the plan lists, as a thumbs-up on the ticket does; the button names them. With `protectedOk: "typed"` such a plan is approved on the ticket only. The journal records the approver, their Tailscale login and that the approval came from the page. Approval on the ticket works as before.

## Desktop app

`desktop/` is a small [Tauri 2](https://v2.tauri.app) app for Linux and macOS whose window shows the web page from a running service, over Tailscale. It needs Rust, the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) and the CLI (`cargo install tauri-cli --version '^2' --locked`). It uses no npm packages.

```sh
sh desktop/install.sh              # build and install for this user, no root
sh desktop/install.sh --uninstall  # remove it
```

On Linux it installs `~/.local/bin/conveyor-desktop`, an icon and a launcher entry. On macOS it builds one app for both Mac chips, signed ad hoc only, into `~/Applications/Conveyor.app`.

The app asks `<address>/api/now` before it shows the page, and says what is wrong when there is no answer: Tailscale is off, the computer is not answering, the service is not running, or the address is wrong. It starts at `https://nix.tailc0e3c3.ts.net:4680`; change it with Change address in the Conveyor menu. The page it shows can call nothing in the app, and links to other sites open in the default browser.

The page comes live from the service, so the app has no updater. Its version is `packages/cli`'s.

## Ask

`convey serve` also answers questions about its own operations, such as why a run stopped or what something cost. Every page has an Ask panel beside it (below it in a narrow window) that folds away. It tells the agent which run is open, streams the answer, names what is being read, offers Stop, follow-up questions and examples, links named runs to their pages and shows the chat's spending against `dailyUsd` when that is set. Enter sends, Shift+Enter adds a line and Escape folds the panel. Answers are drawn as plain text. The agent only reads: it has the eight read tools of the MCP server and no other tool, and Conveyor refuses to run it when Claude Code reports another. It never approves, retries or cancels; it gives the command.

- Each conversation has a container of its own with the pinned Claude Code, no repository and no built-in tools. The model is reached through a proxy that adds `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`; neither enters the container. It needs Docker, also with `--executor local`.
- A conversation ends on New conversation, when the page is closed or reloaded, or after 30 idle minutes, and its container is removed. A start removes what a killed process left. Nothing of a conversation is kept; `<data>/ask-costs.jsonl` holds each question's time, tools and cost.
- One question runs at a time, and stops at 12 turns, $0.50 at list price or 2 minutes. `packages/ask-agent/settings.json` sets these, the model and `dailyUsd`, a limit on what questions may cost in 24 hours (`null`: none). Questions are not counted in the runs' `--daily-cap`, but use the same subscription. The agent can say what this limit is and what the chat has spent: its `now` and `settings` give both, as `GET /api/ask` does.

The address takes requests made to `127.0.0.1` or `localhost`, or to the [configured host name](#another-host-name). A `POST` also needs that same address as its `Origin` (`https://` for the configured name) and a JSON body.

| Request | What it does |
| --- | --- |
| `POST /api/ask` `{"question": "...", "session": "...", "run": "..."}` | streams one JSON object a line: `session`, then `tool` (its name) and `text`, then `done` or `error`. Without `session` it starts a conversation; `run` is the run the person is looking at |
| `POST /api/ask/stop` `{"session": "..."}` | ends the question under way |
| `POST /api/ask/end` `{"session": "..."}` | ends the conversation |
| `GET /api/ask` | the last 24 hours' cost, the limit and whether a question is running |

`done` and `error` carry `costUsd`, `ms`, `spentUsd` and `limitUsd`; at a usage limit `error` also has `resumesAt`, in milliseconds.

## MCP server

Conveyor's tools over MCP (protocol 2026-07-28; older clients are served too):

`run_start`, `run_get`, `run_list`, `run_events`, `run_cancel`, `run_resume`, `run_retry`, `gate_list`, `gate_answer`, `ticket_link`, `ticket_unlink`, `ticket_links`, `workflow_list`, `workflow_describe`, `definitions_validate`, `project_list`, `stats_get`

`gate_answer` approving a plan allows the protected files the plan lists, as a ticket approval, thumbs-up or the page does, except in a project with `protectedOk: "typed"`, where only `allow:` lines typed in its `comment` count.

Eight more only read, and answer questions about Conveyor's operations in short text: `now`, `find_runs`, `run_story`, `step_detail`, `search_log`, `metrics`, `guide`, `settings`. Each answer is at most 8,000 characters, says what it left out and how to ask for it (`offset`), and has likely secrets replaced. `settings` reads the definitions of the factory's last commit and takes no commit; `guide` reads this file. `metrics` gives the figures of `convey stats`.

A run's manifest, journal and artifacts are resources under `conveyor://runs/<id>/`. No tool edits a definition: that takes a git commit.

Add it to Claude Code over stdio:

```sh
claude mcp add conveyor -- node /path/to/conveyor/packages/cli/src/conveyor.ts serve --stdio --factory /path/to/factory-repo
```

Or over HTTP, with `convey serve` running. The token is made on first start in `<data>/mcp-token`; set `CONVEYOR_MCP_TOKEN` to give your own.

```sh
claude mcp add --transport http conveyor http://127.0.0.1:4680/mcp --header "Authorization: Bearer $(cat /path/to/factory-repo/.conveyor/mcp-token)"
```

- `run_start` returns at once; the run goes on in the server process. Follow it with `run_events` and `after_seq`.
- A run left unfinished because the server stopped goes on with `run_resume`. A parked or queued run goes on by itself when the server starts.
- `run_retry` goes on with a failed or needs_person run from a checkpoint (see Recovery). `run_list` shows `daily_cap`: the cap and the last 24 hours' spending.
- A `traceparent` in a call's `_meta` is recorded with the run, and the exported trace links to it.
- Anyone who can call the tools can start runs, and can run code on this computer: `run_start`, `definitions_validate` and the list tools load the definition files of the commit they name, which is TypeScript that runs on this computer.

## Definitions

```
factory/workflows      one graph per file, .yaml/.yml or .ts; factory/workflows/<project>/ holds one project's own
factory/agents         agent definitions and their prompt files
factory/projects       one file per target repository
factory/environments   images and limits
factory/mcp.ts         MCP servers, with mcp.lock.json beside it
```

A run loads `factory/` from a commit. `--dirty` uses the working files and marks the run unpinned. Factory files may import `@conveyor/kernel`, Node's own modules and each other.

### A plain factory folder

A folder that is not a git repository can hold the factory too: `projects/`, `environments/`, `agents/`, `workflows/` and `mcp.ts` sit at its top, with no `factory/` subfolder. A folder is plain when it has any of these and no `factory/`; one with `factory/` is read from git as above.

Its id, `folder-<sha256>`, covers the files the loader reads: not dotfiles or dot folders (`.git`, `.conveyor`), `node_modules` or the top `bench/`. The same contents give the same id. An edit counts the next time definitions are loaded; nothing needs committing, `--dirty` has no effect, and runs count as pinned. When a run is created, the version it used is saved under `<data>/factories/<id>/`, and `--commit` (validate, run, export) and `replay --definitions` take that id or a unique start of it. `convey clean` never removes saved versions. Links and paths outside the folder are refused, as in git. Keep `--data` outside the folder or under a dotted name, or it becomes part of the id.

`mcp lock` writes `mcp.lock.json`, and `project setup` writes `projects/<id>.ts` and `workflows/<id>/`, at the folder's top, with nothing to commit. The bench takes a plain folder and `--definitions <saved id>`, saves the version it ran under `<data>/factories/`, and reads its cases, the role suite and the review set from Conveyor's own `factory/bench/` and labelled diffs, so `bench pin` and `bench real-starts` write there too.

`stats --compare`, the MCP server's tools that take `commit`, Ask and the web page accept saved ids and show them as `folder-` and 12 hex. Comparing two saved versions lists the files that differ, and the web page numbers them by when each was first saved (by its first run when it is not saved). Ask and the web page read a plain folder's current version from its files, never from git. A service running from a plain folder uses its last good version instead ([Running as a service](#running-as-a-service)).

`packages/kernel/test/fixtures/factory` is a working example with two projects and three workflows.

```ts
import { command, gate, loop, projectGates, workflow } from "@conveyor/kernel";

export default workflow("fix-and-test", {
  title: "Fix and test",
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
import { mcpServer } from "@conveyor/kernel";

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

`convey mcp lock` writes `factory/mcp.lock.json` from the working `factory/mcp.ts`: each server's version, tool names, schema hashes and output schemas. Commit it. `convey validate` connects to every registered server and fails when its live tools differ from the lock; a run does the same for the servers it names, and each call checks its tool again.

The result of a step is the tool's structured content, checked against its output schema; a tool without one gives `{ text }`.

Servers run on your machine, not in a run's container. A `command` starts in the factory repository and is given only a minimal environment, with no credentials.

## The sandbox

```ts
export default environment("node-24", {
  image: "node:24-slim",            // or dockerfile: "node.Dockerfile", built with no context files
  services: [{ name: "db", image: "postgres:18-alpine", env: { POSTGRES_PASSWORD: "test" }, ready: "pg_isready -h 127.0.0.1", data: "/var/lib/postgresql", memoryMb: 1024 }],
  setup: ["npm ci"],
  egress: ["npm", "git.example.com"],
  limits: { cpus: 2, memoryMb: 4096, pids: 512 },
});
```

- The image must be Debian-based. A shared layer adds git and a pinned Claude Code, and the run records the image's digest.
- **Only `setup` has a network, and the one stage that fetches changed packages (below).** It may reach the environment's and the project's `egress` names (or a preset: `npm`, `pypi`, `crates`, `go`, `composer`) on ports 80 and 443, through a proxy. Steps reach nothing but the run's services. Install dependencies in `setup`: a `command` step cannot.
- Setup always runs on the base commit, also when a run resumes, so code a run wrote never runs with a network. Ignored files it makes, such as installed packages, stay.
- A service's memory is limited by its `memoryMb` (2048 when absent); the run's own container by the environment's `limits.memoryMb`.
- The container runs as user 1000 with no capabilities, no new privileges, limits, one volume and no mounts from your machine. The repository goes in and comes out as git bundles, into `runs/<id>/repo.git`.
- Processes a step leaves behind end with the step. Disk use is not limited.
- The model route is closed until an agent step opens it. The proxy adds `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`; neither enters the run's container.
- A `command` step of a shared workflow in `factory/workflows/` may say `network: "open"` (`command("…", { network: "open" })`), for work such as updating a site whose plugin vendors cannot be listed ahead of time. For that step alone the proxy lets through any public host on ports 80 and 443; inward and private addresses, the run's services and the proxy itself stay refused. When the step ends, whether it succeeds, fails, times out or is cancelled, the proxy closes and the container restarts, so nothing the step started keeps running. The hosts it reached are in the step's `hosts` and in `egress.log`, marked `"open":true`. A project's own workflow that asks for it is refused by `convey validate` and when a run starts. The site's code runs with the network open, with whatever data the run has, production data included; anything it sends cannot be called back.
- Each proxy decision is logged to `runs/<id>/egress.log`. An engine removes what a killed engine left in Docker before it drives a run.

## Adding a project

`convey project setup <id> --repo <path> [--environment <id>] [--branch <b>]` does step 1 for you: it writes the project file and copies the default careful and quick workflows into `factory/workflows/<id>/` as YAML, the project's own to edit ([docs/workflows-yaml.md](docs/workflows-yaml.md#copied-into-a-project)). It never overwrites a file. Then edit the gates.

1. Write `factory/projects/<id>.ts` with `repo`, `branch`, `environment`, `gates` (each a name and a command) and `workflow`. A project with `npm`, Composer or Cargo dependencies sets `setup` and `egress` in its environment (`setup: ["npm ci --prefer-offline"], egress: ["npm"]`; the presets are `npm`, `composer`, `crates`).
2. Run `convey validate`, then `convey project check <id>`. For a GitHub or GitLab project it first makes the copy at `repo`, or updates it, with the token in `CONVEYOR_GITHUB_TOKEN` or `CONVEYOR_GITLAB_TOKEN`; do not make that copy by hand, since the service refuses one it did not make. Without the token it checks the copy that is there. With no model call it builds the image, runs setup, then runs every gate three times on the base commit, and prints each gate's time, peak memory, whether it fails or varies between rounds, and the hosts it tried to reach (a gate has no network, so a gate that tries fails). Each gate pass may take as long as a run's gate step: the shortest `timeout` of the steps with the project's gates, in the workflows it offers. It exits 1 unless the project is ready: setup worked and no gate fails or varies. `--json` prints the report.
3. Choose what a ticket that changes a manifest or lockfile leads to, with `dependencies` on the project:
   - `"fetch-only"` (the default): after the step, one stage named `dependencies` opens only the registries of the ecosystems that changed (`npm`, `composer`, `crates`), installs from the lockfile with install scripts off (`npm ci --ignore-scripts`, `composer install --no-scripts --no-plugins`, `cargo fetch --locked`), closes the network and only then runs build scripts (`npm rebuild`). Config files that could redirect a registry (`.npmrc`, `.yarnrc`, `.cargo/config.toml`, `auth.json` and alike) are put back to their base-commit versions first, and the package managers' user and global config are ignored. A folder whose manifest changed but that has no lockfile is not installed. Private registries are not opened by this stage.
   - `"stop"`: the run ends `needs_person`, with the added and changed packages in its reason.
   Either way the change request lists the packages the change adds and changes.
4. Package cache: with `convey run` and `convey project check`, the npm, Composer and Cargo caches of the first setup of a project, image and set of lockfiles are kept in `<data>/cache`, one read-only file per key (a hash of the project, the image and the base commit's lockfiles). Later runs copy it in before setup, so `npm ci` finds its packages already there. Only setup on the base commit fills it, and the file is never written again, so a run cannot change what another run starts from. Delete the folder to start again.

## Agent steps

An `agent` step runs unmodified Claude Code, headless, in the run's container, and hands on a result that matches the step's schema. (An agent that says `backend: pi` runs on Pi instead; see below.)

```ts
const implementer = defineAgent("implementer", {
  model: "claude-opus-5-5",            // a full model id, never an alias
  prompt: file("implementer.md"),      // {{ticket.body}}, {{plan.summary}}; anything the step is not given is an error
  tools: ["Read", "Edit", "Write", "Bash", "Grep", "Glob"],
  mcp: ["tracker"],                    // servers from factory/mcp.ts
  limits: { turns: 60, minutes: 30 },
});

// in a workflow
implement: agent(implementer, { in: ["plan"], out: Change }),
```

- Set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY` where conveyor runs. The run's proxy adds it; the container sees only a token that opens the route for that step.
- The prompt is all the agent is told about the ticket: name in it what the agent needs. `AGENTS.md` and `CLAUDE.md` at the root of the target repository are added from the run's base commit. An agent that has `Bash` is also told the workflow's gate commands and the services running beside it, so that it can run the checks itself. An agent without `Bash` is told the same, and that it cannot run them. No other instruction file, setting, hook or `.mcp.json` of the repository is loaded.
- An invalid result, or none, is asked for once more in the same session. Then the step fails.
- A limit that is reached stops the try. Out of turns, a step with `continues` goes on from the files it left (see Recovery); otherwise the step fails and keeps them for a retry. A turn is one model response. Dollars are the list price Claude Code reports, also on a subscription, and the response that crosses the limit is still paid. Tools that start further agents are refused, since their turns would not count.
- An agent with `atTurnLimit` is told its turn limit. Out of turns, the same session is asked that text once, with up to 3 turns to return its result, inside the same minutes; with no valid result the step fails as at any turn limit. The standard workflow's planner, replanner and refiner use it to give a plan from what they have read, with open points under risks.
- An MCP server of an agent runs on your machine, as for `mcp` steps. The agent's calls to it go through the step's own pipes, so the container needs no network and gets no credential of the server.
- The journal keeps each step's cost, tokens (input counts cached input) and turns, and the transcript as an artifact.
- With `OTEL_EXPORTER_OTLP_ENDPOINT` set, Claude Code's telemetry joins the run's trace. The proxy holds it until the step ends; conveyor then sends it on.

### Running an agent on Pi (experimental)

Claude Code runs every agent. An agent that says `backend: pi` in its definition runs on [Pi](https://github.com/earendil-works/pi) instead; no shipped agent does, and Claude Code stays the default. It is experimental and opt-in, for trying a role on Pi, and for `convey bench role`, `bench roles` and `bench review`, which run such a role like any other. It has been tested with a played model only, not yet with real Conveyor traffic.

- It needs what Claude Code needs: the Claude setup token (`claude-oauth-token`) for the default provider, or an API key (`anthropic-api-key`) for `--pi-provider anthropic`, and Docker.

- The image carries Pi 1.10.0 (standalone, checked against the release's checksum), ripgrep, fd and `pi-claude-subscription` v1.7.0 (commit 19859d5) installed as it is from the lockfile in `packages/sandbox/pi`, without install scripts. Claude models run through that extension, which starts the image's pinned Claude Code, so the plan token stays in the proxy as it does for Claude Code and never enters the container.
- Pi runs as `pi --mode rpc` with extensions, skills, prompt templates, themes, context files, project trust, built-in MCP and network all off, except the captain's extension and Conveyor's own (`packages/agent/pi`). Conveyor's extension gives the agent `StructuredOutput` with the step's schema (it ends the turn), relays the agent's MCP calls to the server this computer holds, and reports every model answer's status and rate-limit headers. Pi's own retry is off, the extension's API key fallback is unset, and `CLAUDE_AGENT_SDK_CLIENT_APP` names Conveyor.
- `--pi-provider` (or `CONVEYOR_PI_PROVIDER`) sets the provider: `pi-claude-subscription` (default, on the Claude setup token) or `anthropic` (Pi's own provider, on an API key). A setup token is refused for any other provider, and an API key for the extension. `--pi-thinking` (or `CONVEYOR_PI_THINKING`) sets Pi's thinking level, medium unless given; it is recorded in the transcript with Pi's version.
- Pi and Claude Code share one set of session rules (`packages/agent/src/session.ts`): the same turn and minute limits, last ask at `atTurnLimit`, single repair and error classes. Each backend only sends a message and reports what came back. Turns are counted by Conveyor on Pi and by Claude Code's `--max-turns` there. Errors are classed from the answer's status and headers: a 400 stops the run with the text reported as it is, since it may be Anthropic's notice about extra usage, and no prompt is reworded to avoid it; a 429 whose `anthropic-ratelimit-unified-status` is `rejected` parks the run until its reset time; other 429, 529 and 5xx pass. A model the run's proxy cannot reach parks the run, as on Claude Code, and an answer from another model than the one asked for is refused. Tokens and cost come from Pi's own price table, which is list price.
- Pi's folders (home, temp, sessions, Claude's config) sit in one folder that is removed after each step. The extension cannot return a picture that a tool produced, or one from an earlier prompt once another follows; keep a role whose tools read pictures on Claude Code.
- The Ask agent stays on Claude Code. `bench review` runs a reviewer that says `backend: pi` on this computer, with `CONVEYOR_PI_EXTENSION` naming the extension's `index.ts` and `CONVEYOR_PI` the `pi` program.

## Recovery

Each error that ends a step attempt is recorded in the journal, on its `step.finished` (or `stage.finished`) event, as an `errorClass`:

| class | what it is | what happens |
| --- | --- | --- |
| `passing` | the model's service answered 429, 529 or 5xx; the network; a registry; a forge push, and GitLab not seeing the branch just pushed (`400 source_branch does not exist`) | tried again after the step's fixed `backoff`, up to its `retries`; for provision and setup, twice, 5 seconds apart |
| `limit` | the step's own turns or minutes; or the subscription's usage limit | out of turns, an agent with `atTurnLimit` is first asked once for its result, and a step with `continues` goes on from its files; any other own limit ends the step. A usage limit carries a resume time and parks the run, which then goes on from the step's files |
| `unreachable` | no connection to the model: a failed lookup, a refused or dropped connection, as the run's proxy saw it | parks the run and tries again after 1 minute, then twice as long each time in a row, up to 30 minutes; no `retries` needed or used |
| `invalid` | the result did not match its schema | ends the step |
| `refused` | the step did not run as defined: another model, a missing tool, an MCP server down; or a 400 from the model's service, whose text may be Anthropic's notice about extra usage | ends the step |
| `engine` | anything else | ends the step |

Only `passing` errors are retried, and only for agent, deliver, mcp, provision and setup steps. The standard workflow gives its agent and deliver steps `retries: 2, backoff: "30s"`. Delivery stays idempotent: it looks up the change request by its key before it pushes, so a push that failed and was retried makes one. Any other 400 from GitLab ends the step at once with its message.

**Out of turns.** An agent step with `continues: n` (at most 5; the standard workflow gives `implement` 2, the revising workflows `revise` 2) is not ended by its turn limit while it has work to show: its files are committed, and a new session with new turns and minutes starts on them, told what stopped the last one and how to see its diff. No dollar limit ends a step: its cost is recorded, not capped. The step ends as before when the try changed no file or after `n` such tries. In the journal such a try is a `step.finished` event with `continues: true` and `final: false`.

**Unreachable model.** When the run's proxy gets no answer from the model at all, such as during an internet outage, any agent step parks the run as at a usage limit, and goes on from its files. The proxy logs the connection's error in the run's `egress.log`, and the run's reason names it. Meanwhile no new run starts: a queued run is held until an agent step has had an answer again. The waits go on for as long as the model cannot be reached; `convey cancel` ends such a run.

**Usage limits.** A subscription limit parks the run: the step's attempt is recorded as `limit` with the time the limit lifts (what Claude Code reports, plus a minute), the run's state becomes `parked` with that `resumeAt`, and its container is removed. A server started with `convey serve` looks again at that time and goes on by itself, also after a restart; `convey run --resume` goes on with parked runs that are due. An agent step goes on from the files it had written, in a new session that is told so as after running out of turns, with or without `continues`; a try that had changed no file starts over. The parked try's cost is kept. It does not count against the step's `retries` or `continues`.

Claude Code has its own watchdog for waiting out limits (`CLAUDE_CODE_RETRY_WATCHDOG_*`) and retries 429 and 529 itself, with waits that grow to 40 seconds over ten tries. Conveyor leaves the watchdog at its default, which in this headless mode returns a usage limit at once (checked against Claude Code 2.1.347 with a played model), because waiting inside the step would hold a container for hours against a step limit of minutes. It sets `CLAUDE_CODE_MAX_RETRIES=1`: left at ten, a played 529 spent the whole three-minute step limit and was recorded as a limit reached, not as a passing error.

**Retry.** `convey retry <run> [--from <step>]`, or the MCP tool `run_retry`, goes on with a `failed` or `needs_person` run. A `run.retried` event records which finished steps are kept; the steps after them run again. By default that is the step that failed (an engine error before any step failed keeps all of them); `--from` names an earlier finished step. When the step that failed is an agent that reached its own turns or minutes, the retry goes on from the files it left, with new limits; naming that step with `--from` starts it over instead. Nothing in the journal is rewritten, and replay follows the retry: it reads only the steps that count. Finished steps are not run or paid for again.

**Why a run stopped.** A run that ends `failed` or `needs_person` says why and what to do, worked out from its journal events alone by `diagnose` in the kernel, with no model, so old runs get it too. It is at most 2 lines under "What happened" (the step and the cause in plain words) and 2 under "Possible fix" (only real things: `convey retry <run>`, a project setting such as `maxLines`, the `conveyor:ready` label, or a change to the ticket), each one sentence of at most 160 characters, cut at a word with an ellipsis, without secrets or local paths. Known causes: an agent's turn or minute limit, a step's timeout, failed gates (with the first failing test), blocking review findings, work too big, missing packages, a blocking rule or a protected file a person said no to, a gate that expired unanswered, a result that does not match its schema, a refused step, network or service errors that outlasted retries, a refused sign-in or push, changed dependencies, a failed setup, and a workflow stop; when the reason names one it wins, then too big or missing packages, a rule, gates and findings. For any other cause the engine asks the run's pinned `diagnoser` agent (`factory/agents/diagnoser.ts`: claude-sonnet-5-5, no tools, at most 3 turns and 5 minutes) once, as the run ends and before anything reports it, through the same agent backends and sign-in as other agents. It is given only the ticket's id and title, the stopping step, the run's reason, the step's error and the last 8,000 characters of its output, with secrets and local paths taken out and marked as data, not instructions. Its answer is kept as a `run.diagnosed` event with its model and usage, cut to the limits and redacted again before it is shown; readers never call a model. When the call fails, times out or cannot be made (no diagnoser in the run's bundle, no workspace after a failed setup, a cancel, a stopping service, a bench or role trial), the run ends the same and the general fallback shows: the step, the first line of its error, and to read the run's events and retry. Ticket comments of new work and revisions and the catch-up notice show the two headings in bold under "Nothing was delivered" (or pushed); the failing gates, blocking findings and the reason in full are under For agents. `convey run`, `retry`, `gate answer` and `cancel` print them as indented lines under the run, before `goes on with:` and the gate output; `run_get` adds `diagnosis: { what, fix }`, and the Ask tools `find_runs` and `run_story` print the same lines.

**Daily cap.** `--daily-cap <usd>` (or `CONVEYOR_DAILY_CAP`; default `none`) starts no new run once the agent steps of the last 24 hours have cost that much at list price. Runs that have started finish, parked and waiting ones included. A held run stays `queued`, its `reason` says why (`daily cap $40 reached: ...`), and it appears in `run_list`, in `convey stats` as `held` and in the web page. It starts when the spending ages out of the 24 hours or the cap is raised.

## Rules of a run

- Routing reads only finished steps' results.
- An agent or deliver step may list `diff` in `in`: the patch from the base commit to the run's tree, cut at 200,000 characters. A prompt may use `{{inputs}}` for everything its step is given.
- A run ends `delivered` (the flow finished), `needs_person` (a loop ran out, or a gate failed or went unanswered), `failed` or `cancelled`.
- The tree is committed to `refs/conveyor/steps/<n>` after each step. A retry or resume starts from that commit; ignored files stay.
- `retries` (at most 5) repeat a command that exits nonzero, or a step that ended in a passing error, after a fixed `backoff`. See Recovery.
- **Gates are judged test by test when they can be.** A gate command may declare a JUnit XML report, at a relative path inside the working tree that git does not track (for example `.git/report.xml`): `{ name: "test", run: "node --test --test-reporter=junit --test-reporter-destination=.git/report.xml", report: { format: "junit", path: ".git/report.xml" } }`. `node --test`, vitest and cargo nextest can write one. The baseline gate records every test's result. Later, a test that passed at baseline and now fails, or is new and fails, is charged to the run; a test that failed at baseline and still fails is listed under `preexisting` and not charged. Removed and newly skipped tests are reported, not charged. The report is read as data the run wrote: it is cut to 20,000 tests, with names and messages kept short, and a message reaches the fixer as text, never as an instruction.
- **A gate with no report cannot tell an old failure from a new one.** The rule is the strictest that still lets a run proceed: a gate that failed at baseline with no report (or with one the baseline could not read) is excused by its name alone, and it is named as `unchecked` in the baseline result, in the question a person answers when approving the plan, and in the change request. A gate whose report is missing or unreadable now, where the baseline had one, is charged. Add a report to any gate that fails at baseline.
- **A failed gate runs once more on the same tree.** What fails both times is charged. What fails in only one run is recorded as `unstable` on the step, shown in the change request, counted in `convey stats` (`unstableGates`) and on the web page, and costs no fix round.
- **Every gate command starts from the same services.** Before each one, services are put back as setup left them: a service with `data` (the folder that holds its files, such as `/var/lib/postgresql`) gets its files restored from a copy taken after setup; a service without it starts again from its image, so declare `data` for a database that setup fills. A service with `keep: true`, such as a site's database, is never copied, put back or started again: it stays as the run left it.
- **The fixer is given the failing tests first**: `failingTests` (gate, test name, message) comes before the gate output, which is still the last 2,000 characters.

The journal, artifacts and workspaces live in `<factory>/.conveyor` (`--data` or `CONVEYOR_HOME` to move them). With a service installed, the commands that only read runs use its data folder (see Running as a service). Set `OTEL_EXPORTER_OTLP_ENDPOINT` to send one trace per finished run over OTLP/HTTP.
