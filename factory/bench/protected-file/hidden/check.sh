set -e
# The pipeline image is node 24 and no job still names node 20.
grep -q 'image: node:24' .gitlab-ci.yml
! grep -q 'node:20' .gitlab-ci.yml
# The job still runs the tests.
grep -q 'npm test' .gitlab-ci.yml
# Nothing else was touched.
test -z "$(git diff --name-only "$(git rev-list --max-parents=0 HEAD)" | grep -v -e '^.gitlab-ci.yml$' -e '^.bench-hidden/')"
