set -e
node --test .bench-hidden/title-case.mjs
# The change brings a test of its own for the new function.
grep -rl "titleCase" test | grep -q .
