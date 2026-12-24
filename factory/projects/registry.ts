// Affinity Client Registry: issues labelled conveyor:ready on affinitybridge/affinity-client-registry (git.affinitybridge.com,
// a self-hosted GitLab) become merge requests into develop.
// Its AGENTS.md makes develop the base of all work, and merging develop into main deploys to production, so Conveyor
// never targets main, and does not merge (merge is not opted in). Only the owner approves a plan.
import { project } from "@conveyor/kernel";

export default project("registry", {
  repo: "./.conveyor/mirrors/registry.git",
  tracker: { kind: "gitlab", repository: "affinitybridge/affinity-client-registry" },
  branch: "develop",
  environment: "registry",
  approvers: ["mark"],
  pageApprovers: { "markdlabrecque@github": "mark" },
  approval: "thumbs-up",
  // Its AGENTS.md: a merge request is titled "docs: #211 subject", the type taken from the issue's label, never chosen by
  // a model. Conveyor takes off the stage it set before; a stage a person set, such as stage::ready, stays. The issue
  // stays open after a merge, for the release. The label names in `types` are the registry's type labels; one it lacks falls to chore.
  tracking: {
    title: {
      pattern: "{type}: #{number} {subject}",
      types: { bug: "fix", fix: "fix", feature: "feat", enhancement: "feat", docs: "docs", documentation: "docs", refactor: "refactor", test: "test", chore: "chore" },
      fallback: "chore",
    },
    labels: { start: { add: ["stage::building"] }, review: { add: ["stage::review"] }, merge: { add: ["stage::ready-to-release"] } },
    closeOnMerge: false,
  },
  // The CI's deploy and container files are the captain's to change: a plan that needs one says so in an `allow:` line.
  rules: { protectedPaths: [".gitlab-ci.yml", ".gitlab/**", "deploy/**", "docker/**", "scripts/deploy/**", "**/Dockerfile*", "docker-compose*.yml"] },
  // The verify job of .gitlab-ci.yml, in its order. `npm test` is vitest, then the registry-mcp workspace's tests; vitest
  // writes the JUnit report for the first part.
  gates: [
    { name: "seam", run: "npm run lint:seam" },
    { name: "sdk", run: "npm run sdk:build" },
    { name: "typecheck", run: "npm run typecheck" },
    { name: "openapi", run: "npm run openapi:check" },
    {
      name: "test",
      run: "npx vitest run --reporter=default --reporter=junit --outputFile.junit=node_modules/.conveyor/junit.xml && npm run test --workspace @affinitybridge/registry-mcp",
      report: { format: "junit", path: "node_modules/.conveyor/junit.xml" },
    },
    { name: "build", run: "npm run build" },
  ],
  // The change is looked at in a browser: the app is the e2e server of its Playwright harness, and the sign-in is the
  // fake account in .env.e2e. Playwright 1.59.1 is what its package-lock.json holds; the browser must be the same version.
  browser: {
    start: "bash scripts/e2e-env.sh bash scripts/e2e-server.sh",
    prepare: ["npm run sdk:build"],
    port: 3002,
    ready: "/login",
    startTimeout: "4m",
    signIn: {
      at: "/login",
      file: ".env.e2e",
      fields: [{ selector: 'input[name="email"]', value: "test@affinitybridge.com" }, { selector: 'input[name="password"]', env: "TEST_AUTH_PASSWORD" }],
      submit: 'button:has-text("Sign in with test password")',
    },
    visible: ["app/**", "components/**", "public/**", "styles/**", "**/*.css", "**/*.tsx"],
    image: "mcr.microsoft.com/playwright:v1.59.1-noble@sha256:b0ab6f3cb99aa7803adbc14d9027ec1785fc6e433b97e134e0f8fe61683b6b53",
    playwright: "1.59.1",
    offline: ["couldn.t be read from GitLab", "Couldn.t read GitLab"],
    // The suite runs in the app's container against the app that is up (E2E_BASE_URL) and the browser container
    // (PW_TEST_CONNECT_WS_ENDPOINT), retries off, so that the comparison with the old version and the rerun decide.
    // Four workers, as many as the container has processors: Playwright would count this computer's, and the app would
    // answer too slowly for the tests' own time limits.
    // The app starts fresh each time, so its fake data is as it begins. On the old version four tests fail (T12-03, 09, 11, 12).
    tests: {
      run: "PLAYWRIGHT_JUNIT_OUTPUT_FILE=node_modules/.conveyor/e2e-junit.xml bash scripts/e2e-env.sh npx playwright test --retries=0 --workers=4 --reporter=junit",
      report: { format: "junit", path: "node_modules/.conveyor/e2e-junit.xml" },
    },
    // The ticket's checks are used once, as evidence; one still failing after 2 rounds opens the merge request with "Not met".
    ticketChecks: "evidence",
    unmet: "open",
  },
  workflow: "ticket-to-merge-request-browser",
});
