# Pi Roam plugins: Node as their package.json engines ask, and git with a name for tests that commit.
FROM node:26.15.1-trixie
RUN git config --system user.email "ci@conveyor.invalid" \
 && git config --system user.name "Conveyor"
