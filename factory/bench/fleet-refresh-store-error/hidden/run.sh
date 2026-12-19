#!/bin/sh
# The hidden test joins the repository's own CLI test file, whose helpers it uses, and needs rusqlite as a dev dependency,
# which the base lacks and the delivered change adds. rusqlite is already in Cargo.lock, so nothing is fetched.
set -eu
cd "$(dirname "$0")/.."
grep -q '^rusqlite' crates/fleet/Cargo.toml || sed -i 's/^tempfile = /rusqlite = { version = "0.44.0", features = ["bundled"] }\ntempfile = /' crates/fleet/Cargo.toml
cat .bench-hidden/store_error.rs >> crates/fleet/tests/cli.rs
exec cargo test -p fleet --test cli --offline hidden_ -- --test-threads=1
