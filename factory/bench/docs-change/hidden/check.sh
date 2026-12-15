set -e
# The README now explains the second argument, and only documentation changed.
grep -qi "greeting" README.md
grep -q 'greet("Ada", ' README.md
test -z "$(git diff --name-only "$(git rev-list --max-parents=0 HEAD)" -- src test)"
