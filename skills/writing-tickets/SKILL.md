---
name: writing-tickets
description: Turn a request into a ticket Conveyor can build - grill out ambiguities, write outcome, scope, decisions, blast radius and done-when, cold-read it, split it when it is too big for one change, and label conveyor:ready once the user says to start. Use when asked to write, file, or open a ticket or issue, to review or prepare an existing ticket for agents, or to break work into tickets.
---

# Writing tickets

Conveyor plans and builds from the ticket. Its planner reads the current code and works out files and steps, so the ticket carries what the code cannot tell it: the result wanted, the boundaries, and the decisions. A choice left open in a ticket is a defect, because the agent that meets it guesses or the run stops.

The request arrives as a description from the user or as an **existing ticket** (a number or URL). For an existing ticket, its body, comments and linked tickets are the request; read all of them, and rewrite its title and body in step 6 instead of creating one.

Tracker commands are in [GITHUB.md](GITHUB.md) and [GITLAB.md](GITLAB.md). Read the one for the target repo's `origin` before step 6. Run commands from inside the target repo.

## Steps

1. **Investigate.** Read the code, docs and tickets the request touches. Facts are yours to find; the user only makes decisions. Also find:
   - **The project's settings**, for an installed service in `<data>/factory/projects/<project>.ts` (default `~/.local/share/conveyor/conveyor/factory/projects/`; `convey status` names the folder), else in `factory/projects/<project>.ts` of the factory repository: target `branch`, `rules` (`maxFiles` and `maxLines`, default 30 and 1000; `protectedPaths`), `labels`, `tracker.label`. When you cannot find the file, say so and use the defaults.
   - **Prerequisites**: everything the request assumes exists (a file, feature, setting, project, package). Check each on the target branch, not on your checkout. A missing one is part of this ticket or belongs to another ticket that this one waits for.
   - **Surfaces**: every place the change must reach, such as CLI, API or MCP, web, validation, docs, tests. Search for how a similar thing is wired today.

2. **Grill.** Run the `grilling` skill if you have it; otherwise ask the user all open questions in rounds, each with your recommended answer. Cover scope edges, edge-case behaviour, data and migration, which existing pattern to follow, rollout, and what "done" means. Done when the user confirms shared understanding. No choice is left "to be decided" or "for the owner": settle it, or put that part out of scope.

3. **Check what a run cannot do.**
   - A run has **no network** and cannot capture real data. For an outside service or format, put a real sample or its contract in the ticket (with secrets and personal data removed), or put that part out of scope. Never let the ticket imply invented details are fine.
   - **New packages** not in a lockfile: name them.
   - **Protected files** (CI files, deploy scripts, `AGENTS.md`, `CLAUDE.md`, licence files, and the project's `protectedPaths`): name them. The plan then waits for a person's approval.

4. **Size and split.** Estimate changed lines (added plus removed, tests and lockfiles included) and files. Split when the total is over the project's limit, or near enough that a wrong guess would break it, or when the pieces are independently useful. Cut into tickets that each leave the product working. Restate shared context in each rather than pointing elsewhere. Note which ticket must wait for which.

5. **Cold read.** Write the draft to a scratchpad file. Give a fresh subagent only that draft (all drafts, when split) and the repository, without this conversation:

   > Read this ticket and the repository. Do not change anything. List (1) every choice about the result you would have to guess, (2) everything the ticket assumes exists that you cannot find on `<branch>`, (3) places the change must reach that the ticket misses, (4) whether it fits in `<maxLines>` lines and `<maxFiles>` files. Say "none" for an empty list.

   Settle what it finds: look up facts yourself, take decisions back to the user, then fix the draft. One round is enough unless the fixes changed the scope. With no subagents available, tell the user the cold read was skipped.

6. **File** in this order: the ticket (or parent ticket, then each child ticket), then the waits, then the label.
   - **Waits**: `convey link <ticket> --after <ticket>` for each, with Conveyor's ticket ids (the project's prefix and the issue number). A "depends on" line in the text does not hold a run. When `convey` is not available, tell the user the command to run.
   - **Label**: add `conveyor:ready` only when the user has said to start, since it starts a run at once and spends model money. Otherwise leave it off and say how to add it. Set the waits first.

7. **Report** each ticket as a Markdown link, with what it waits for.

## The ticket

**Title**: the outcome in plain English a non-developer client can read, not the mechanism. No class names or file paths. About ten words at most.

| Instead of | Write |
|---|---|
| `Classifier and report builder disagree on scope: 669 nodes unclassifiable` | 669 pages can't be sorted for migration |

**Body**:

```markdown
## Outcome

<Two to four sentences: what changes, who it affects, why it matters.>

## Scope

**In**

- <boundary>

**Out**

- <adjacent work a reader would assume is included, and where it goes instead>

## Decisions

- <each choice made while grilling, as a statement, with the edge cases>
- <constraints: pattern to follow, samples of outside data, new packages>

## Blast radius

- **Touches:** <areas and surfaces>
- **Could break:** <existing behaviour or data at risk, or "nothing", and why>
- **Who is affected:** <users, projects, services>
- **Undo:** <how, and what cannot be undone>
- **Protected files:** <names, or none>

## Done when

- [ ] <result a reviewer can check from the change or a test>
```

No per-file plan and no model name: the planner works out the first and the factory sets the second. Name a file only when the choice of file is itself a decision. "Done when" holds what a run can check; a check that needs a person, a network or production goes in the body as a note for after merge.

## Labels

Only Conveyor's labels drive the workflow.

| Label | Who sets it | Rule |
|---|---|---|
| `conveyor:ready` (or `tracker.label`) | you, on the user's go-ahead | Starts a run on the next poll. Conveyor creates it. |
| `conveyor:careful` | you, for a wide blast radius: data migration, auth, money, hard to undo, several surfaces | The plan waits for a person. Only where the project's `labels` maps it. |
| `conveyor:quick` | you, for a small blast radius: a few files, easy to undo | No plan approval and no review. Only where the project's `labels` maps it. |
| `conveyor:no-plan-review` | never you | |
| `conveyor:running`, `:review`, `:approval`, `:needs-person` | Conveyor | Never add or remove them. |

Add `careful` or `quick` together with the ready label. Also add the project's own labels (area, type) from its real label list, one per axis; do not invent one.

## Estimate

Only when the tracker carries estimates or the user asks: hours for a human developer to do the whole request without AI (orienting, coding, testing, QA, review, deploy). When the range is genuine, use its top. Set it as GITHUB.md or GITLAB.md says.
