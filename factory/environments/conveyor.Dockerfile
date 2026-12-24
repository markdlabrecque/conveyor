# Conveyor's own checks on Node 24. node:24-slim has no git and no git identity; 31 tests make git repositories and commit
# in them. node:24-trixie carries git, and the identity is set system-wide. Delivery uses `git merge-tree --merge-base`,
# which needs git 2.40 or newer; the bookworm images stop at 2.39.
FROM node:24-trixie
RUN git config --system user.email "ci@conveyor.invalid" \
 && git config --system user.name "Conveyor"
