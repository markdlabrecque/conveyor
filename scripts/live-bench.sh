#!/bin/sh
# The one way to start a live bench run on the model token. Its path and arguments never change, so a single
# "Always allow" in Secrets can cover it. What to run comes from bench-live.json in the repository it is started in
# (case ids or "all", trials, stop in dollars). The ceiling below is in this script, so the file cannot raise it.
# Changing this script changes its fingerprint, and Secrets asks again.
set -eu
CEILING_USD=10
root=$(git rev-parse --show-toplevel)
cd "$root"
mkdir -p .foundry
log=.foundry/live-bench.log
# Reads the settings and prints: <cases> <trials> <stop>, with the stop never above the ceiling.
set -- $(node -e '
  const s = JSON.parse(require("node:fs").readFileSync("bench-live.json", "utf8"));
  const ceiling = Number(process.argv[1]);
  const stop = Math.min(Number(s.stopAtUsd), ceiling);
  const trials = Number(s.trials);
  if (!(stop > 0) || !Number.isInteger(trials) || trials < 1 || trials > 10) { console.error("bench-live.json: bad trials or stopAtUsd"); process.exit(2); }
  const cases = Array.isArray(s.cases) && s.cases.length && s.cases.every((c) => /^[a-z0-9-]+$/.test(c)) ? s.cases.join(",") : "all";
  console.log(cases, trials, stop);
' "$CEILING_USD")
cases=$1; trials=$2; stop=$3
if [ "$cases" = all ]; then
  exec npm run foundry -- bench run --yes --trials "$trials" --stop-at-usd "$stop" >> "$log" 2>&1
fi
exec npm run foundry -- bench run --yes --case "$cases" --trials "$trials" --stop-at-usd "$stop" >> "$log" 2>&1
