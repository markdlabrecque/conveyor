#!/bin/sh
# The hidden test joins the repository's own media upload tests, whose helpers it uses; nothing is fetched.
set -eu
cd "$(dirname "$0")/.."
cat .bench-hidden/webp_orientation.rs >> tests/admin_media.rs
export DATABASE_URL=postgres://postgres:password@db:5432/laravel APP_ENV=local APP_DEBUG=false
exec cargo test --offline --test admin_media hidden_ -- --test-threads=1
