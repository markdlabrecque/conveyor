# Measures page: proposed new metrics

Ticket CNV-28. This explores new metrics for the Conveyor **Measures** page that use only the run data Conveyor
already records. The goal is efficiency and high leverage. The ticket says "Foundry"; this document takes it to
mean this repository's run journal. Nothing here is built yet, and no benchmark was run.

**The ranking is an estimate.** It is reasoned from what the code records, not from real run numbers. The
repository holds no journal of real runs, so check each metric's leverage against real runs before building it.

## 1. What the page shows today

The page (`packages/web/page/measures.js`, `MEASURES`) asks four questions. The numbers come from `runMeasures`
and `runFigures` in `packages/kernel/src/stats.ts`.

| Question | Tiles (measure) |
|---|---|
| Do tickets get finished? | Delivered (`deliveryRate`), Merged (`mergedRate`), Edited by a person (`peopleCommitRate`), Follow-up changes (`revisions`) |
| Where does the time go? | Start to finish (`durationMs`), Waiting for you (`gateWaitMs`), plus a per-run stack of working / waiting / paused-or-starting time |
| How much gets redone? | Passed first time (`verifyFirstTryRate`), Repair rounds (`fixRounds`), Stopped by a rule (`ruleBlocks`), Sent back by review (`reviewBlockRate`), Flaky tests (`unstableGates`) |
| What does it cost? | Cost (`costUsd`), Text read (`inputTokens`), Text written (`outputTokens`), plus a per-run cost chart |

The page also has a version comparison of two definitions commits (`compare`), a table of every run and a
per-step table (duration, cost, text read and written, waiting for you). Every average is a mean per finished
run.

## 2. What is already recorded

From `packages/kernel/src/journal.ts` (projections built in `sqlite.ts`) and the events written by `engine.ts`
and `packages/trackers/src/intake.ts`:

- **RunRow**: `project`, `workflow`, `definitions` (commit), `ticket`, `priority`, `state`, `reason`, `createdAt`,
  `finishedAt`, `resumeAt`.
- **StepRow**: `step`, `visit`, `kind`, `model`, `attempts`, `status`, `startedAt`, `finishedAt`, `loop`, `round`,
  `baseline`, `inputTokens`, `outputTokens`, `costUsd`, `turns`, `output`. The output carries review `blocking`,
  `rules.blocked`, and the gate's `unstable` and results.
- **GateRow**: `step`, `visit`, `question`, `choices`, `openedAt`, `expiresAt`, `answeredAt`, `choice`.
- **Events** (payloads read with `store.events(runId)`):
  - `run.finished` {`state`, `reason`, `routed`, `errorClass`, `stopped.step`, `stopped.output`}. When a rule
    stopped the run, `reason` ends with `(rule: …)`.
  - `run.parked` {`step`, `resumeAt`, `reason`}; `run.held` {`reason`, `capUsd`, `spentUsd`};
    `run.retried` {`keep`, `from`, `was`: {`state`, `reason`}}.
  - `step.finished`, one per try, {`kind`, `usage`, `errorClass`, `parked`, `continues`, `final`, …}.
    `errorClass` is one of `passing`, `limit`, `unreachable`, `invalid`, `refused`, `engine` (`errors.ts`).
  - `gate.opened`, `gate.answered`, `gate.expired`.
  - `ticket.fast` (what the no-plan-review label came to), `ticket.command` {`via`, `outcome`}.
  - `change.observed`, `change.outcome` {`state`, `peopleCommits`, `revisions`, `url`}, each with its event time `at`.

`stats()` can already group runs by `model` and by `approval` (person / label / none), but the page shows
neither grouping.

## 3. Proposed metrics, ranked by leverage

Leverage means how much a person could cut cost or time, or raise delivered work, by acting on the number.
Effort: **S** is a few lines in `stats.ts` plus a tile in `measures.js`; **M** also needs per-run event reads
(`store.events`), which are slower than the projections; **L** is a new chart or view.

### 1. Cost per merged change
- **Question:** what does one accepted change really cost?
- **Fields:** step `costUsd`; `change.outcome.state`.
- **Computed:** sum of `costUsd` over every run in the filter (failed and cancelled runs included) ÷ the number of
  `merged` outcomes.
- **Decision:** the true unit cost. Use it to choose a workflow, a project setting or a definitions version,
  where cost per run hides the runs that delivered nothing.
- **Effort:** S. Outcomes are already loaded in `stats()`.

### 2. Wasted spend
- **Question:** how much money went to work nobody kept?
- **Fields:** run `state`; step `costUsd`; `change.outcome.state`.
- **Computed:** cost of runs that ended `failed`, `needs_person` or `cancelled`, or whose change request was
  `closed` unmerged, ÷ total cost. Split by these four reasons.
- **Decision:** where to cut: stop earlier in a failing loop, tighten plans, or skip tickets of a kind.
- **Effort:** S.

### 3. Where runs stop
- **Question:** which step or rule ends most of the runs that do not deliver?
- **Fields:** `run.finished` `stopped.step`, `errorClass`, the `(rule: …)` names in `reason`.
- **Computed:** count of non-delivered runs per stopped step, per error class and per rule name, with their cost.
- **Decision:** points to the one step, gate or rule to fix first.
- **Effort:** M (reads `run.finished` per run).

### 4. Repair cost share
- **Question:** how much of the cost and time goes to redoing work?
- **Fields:** step `round`, `loop`, `costUsd`, `startedAt`, `finishedAt`.
- **Computed:** cost and duration of steps with `round > 0`, grouped by `loop` (`approve` replans, `verify`
  fixes, `review` rework), ÷ the run totals.
- **Decision:** whether better first attempts (plans, prompts) or cheaper checks pay off more. It also separates
  replans from fixes, which `fixRounds` counts together.
- **Effort:** S.

### 5. Results by model
- **Question:** which model gives the most delivered work per dollar?
- **Fields:** step `model`, `costUsd`, gate first-try status, `round`; outcomes.
- **Computed:** cost per merged change, `verifyFirstTryRate` and `fixRounds` per model, using the existing `model`
  grouping. A run counts once under each model it used, so compare a step's model rather than the run's.
- **Decision:** which model each agent step uses.
- **Effort:** S–M (the grouping exists; the page needs a selector).

### 6. Plan approval path
- **Question:** do runs approved by the no-plan-review label do as well as ones a person approved?
- **Fields:** existing `approval` grouping (`ticket.command` via label, `approve` gate choice); run `state`;
  outcomes; `gateWaitMs`.
- **Computed:** `deliveryRate`, `mergedRate` and `gateWaitMs` per approval path (person / label / none).
- **Decision:** whether to use the label more, which saves the wait at the approve gate.
- **Effort:** S.

### 7. Wait by gate
- **Question:** which question costs people the most time?
- **Fields:** GateRow `step`, `openedAt`, `answeredAt`; `gate.expired`.
- **Computed:** median and total wait per gate step (`approve`, `clarify`, `protect`, `protectCheck`), and the
  count of expired gates.
- **Decision:** e.g. if `protect` waits are long, ask plans to list protected files up front.
- **Effort:** S (the per-step table already has `gateWaitMs`; this adds counts and expiries).

### 8. Delivery to decision
- **Question:** how long does a delivered change wait for a person to merge or close it?
- **Fields:** RunRow `finishedAt`; `change.outcome` event `at`.
- **Computed:** median of `change.outcome.at − finishedAt` over decided runs.
- **Decision:** shows the review lag after Conveyor is done, which "Start to finish" leaves out.
- **Effort:** S (outcome events are already read; keep their time).

### 9. Time lost to limits
- **Question:** how much time do usage limits and the daily cap cost?
- **Fields:** `run.parked` (`at`, `resumeAt`), the following `run.resumed`; `run.held` {`capUsd`, `spentUsd`}.
- **Computed:** parked time per run (parked → resumed) and the number of held runs per day.
- **Decision:** the daily cap and subscription level.
- **Effort:** M.

### 10. Retry and turn waste
- **Question:** how much is spent on tries that did not count?
- **Fields:** `step.finished` per try: `errorClass`, `usage`, `continues`; StepRow `attempts`.
- **Computed:** cost and count of non-final tries, by `errorClass` (`invalid`, `limit`, `passing`, …).
- **Decision:** tuning of retries, turn limits and output schemas.
- **Effort:** M.

## 4. Not worth adding

- **Tokens per run on their own:** cost already covers them, and the page shows both.
- **A mean beside a median for every measure:** only worth it for duration and cost, where a few long runs skew
  the mean.
- **Flaky tests by test name:** too rare to act on while `unstableGates` stays low.
- **Cost per output token:** says nothing about delivered work.
- **A per-ticket leaderboard:** samples are small and mostly different tickets, so a gap says little.

## 5. Would need new recording

Kept apart: none of these can be computed from the journal today.

- **Cache-read versus fresh input tokens:** `packages/agent/src/claude.ts` sums them into `inputTokens`.
- **Size of the delivered change** (files, lines): `rules.ts` computes `ChangeSize` for the size rule, but no
  field stores it per run. Would allow cost per changed line.
- **Time a person spends reviewing the change request:** only the decision time is known.
- **Ticket type or size labels:** needed for fair comparisons between versions and models.

## Suggested first picks

1 (cost per merged change), 2 (wasted spend) and 6 (plan approval path): all small changes to `stats.ts` and
`measures.js`, using data `stats()` already loads.
