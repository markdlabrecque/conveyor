#!/bin/sh
# The hidden test joins the repository's own CLI test file, whose helpers it uses; nothing is fetched.
set -eu
cd "$(dirname "$0")/.."
cat .bench-hidden/closed_output.rs >> crates/fleet/tests/cli.rs
exec cargo test -p fleet --test cli --offline hidden_ -- --test-threads=1
