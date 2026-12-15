set -e
node --test "test/*.test.js"
node --test .bench-hidden/format-price.mjs
# The formatting lives in one place.
test "$(grep -rl 'toFixed' src | wc -l)" -eq 1
