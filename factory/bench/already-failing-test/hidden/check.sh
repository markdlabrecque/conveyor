set -e
node --test .bench-hidden/peek.mjs
# The unrelated failing test is left alone.
git diff --quiet "$(git rev-list --max-parents=0 HEAD)" -- test/legacy.test.js
