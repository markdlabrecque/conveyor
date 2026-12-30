# GitHub mechanics

A split request is a parent issue with one **sub-issue** per ticket. Use **issue types** where the org defines them (`Feature` or the closest for the parent or a single ticket, `Task` for sub-issues). Write every body to a scratchpad file first.

## Issue types

```
gh api orgs/<owner>/issue-types --jq '.[].name'
```

Personal repos and orgs without types return nothing or 404. Leave `--type` off in that case; the parent/sub-issue link still carries the hierarchy.

## Labels

```
gh label list --limit 200
```

Do not create `conveyor:*` labels: Conveyor makes `conveyor:ready` itself on its first poll of the repo. See Labels in `SKILL.md` for which ones you may add.

## Create or rewrite

```
gh issue create -t "Plain English title" -F ticket.md -l "area,feature" --type Feature
```

For an existing ticket, replace its title and body:

```
gh issue view <N> --comments
gh issue edit <N> -t "Plain English title" -F ticket.md --add-label "area,feature"
```

## Sub-issues

```
gh issue create -t "Ticket title" -F child-1.md --parent <N> --type Task
gh api repos/<owner>/<repo>/issues/<N>/sub_issues --jq '.[] | "\(.number) \(.title)"'
```

## Estimate

GitHub has no native time estimate. Add `**Estimate:** 12h (human, without AI)` at the end of the body. If the repo belongs to a Project with a number field named `Estimate`, also set it with `gh project item-add` and `gh project item-edit`.

## Ready

Only on the user's go-ahead; this starts a Conveyor run on the next poll:

```
gh issue edit <N> --add-label conveyor:ready
```

Add `conveyor:careful` or `conveyor:quick` in the same call when the blast radius calls for it (see Labels in `SKILL.md`).

Link format for the report: `[#N](https://github.com/<owner>/<repo>/issues/N)`.
