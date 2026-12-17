# Foundry's own checks on Node 24. node:24-slim has no git and no git identity; 31 tests make git repositories and commit
# in them. node:24-bookworm carries git, and the identity is set system-wide.
FROM node:24-bookworm
RUN git config --system user.email "ci@foundry.invalid" \
 && git config --system user.name "Foundry"
