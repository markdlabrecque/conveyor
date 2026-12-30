# Converse's Linux checks: Swift as in its swift-linux workflow, and Node as in its CI workflow for the protocol check.
FROM node:22.23.2-bookworm-slim AS node
FROM swift:6.4.2-noble
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && git config --system user.email "ci@conveyor.invalid" \
 && git config --system user.name "Conveyor"
