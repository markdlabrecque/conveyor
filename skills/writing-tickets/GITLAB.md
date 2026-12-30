# GitLab mechanics

A single ticket, or the parent of a split request, is an **Issue** work item; each ticket of a split is its own Issue too, related to the parent, because Conveyor runs issues. Run `glab` inside the repo, or add `-R group/subgroup/project`. Write every body to a scratchpad file first so the Markdown survives shell quoting.

## Labels

```
glab label list --per-page 100
```

Do not create `conveyor:*` labels: Conveyor makes `conveyor:ready` itself on its first poll of the repo. See Labels in `SKILL.md` for which ones you may add.

## Create or rewrite

```
glab issue create -y --no-editor -t "Plain English title" -d "$(cat ticket.md)" -l "Area,Feature"
```

For an existing ticket, replace its title and body:

```
glab issue view <N> --comments
glab issue update <N> -t "Plain English title" -d "$(cat ticket.md)" -l "Area,Feature"
```

## Split requests

Create each ticket as above, then relate it to the parent:

```
glab issue note <child> -m "/relate #<parent>"
```

## Estimate

Add `-e "12h"` when creating (it sets `time_stats.time_estimate`, which the `value-estimates` skill reads), or on an existing issue `glab issue note <N> -m "/estimate 12h"`.

## Ready

Only on the user's go-ahead; this starts a Conveyor run on the next poll. `-l` adds to the labels already there:

```
glab issue update <N> -l conveyor:ready
```

Add `conveyor:careful` or `conveyor:quick` the same way when the blast radius calls for it (see Labels in `SKILL.md`).

Link format for the report: `[#N](https://<host>/<group>/<project>/-/issues/N)`.
