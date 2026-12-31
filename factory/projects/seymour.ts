// Seymour, a CMS on Laravel for Rust: issues labelled conveyor:ready on markdlabrecque/seymour become pull requests.
// Only the owner approves a plan. Conveyor does not merge (merge is not opted in).
import { project } from "@conveyor/kernel";

const db = "DATABASE_URL=postgres://postgres:password@db:5432/laravel";
// The browser step's app: the run's own db service, and a local environment, since .env.example's APP_ENV is local.
// Every command of the step names these itself, so no value comes from a file a change could edit.
const app = `${db} APP_ENV=local APP_DEBUG=false`;
const seymour = "target/debug/seymour";

export default project("seymour", {
  repo: "./.conveyor/mirrors/seymour.git",
  tracker: { kind: "github", repository: "markdlabrecque/seymour" },
  // Its work merges into develop (its last 14 merged pull requests did), and main lacks 14 of develop's commits.
  branch: "develop",
  environment: "seymour",
  approvers: ["markdlabrecque"],
  pageApprovers: { "markdlabrecque@github": "markdlabrecque" },
  approval: "thumbs-up",
  dependencies: "fetch-only",
  // A merged change closes its issue.
  tracking: { closeOnMerge: true },
  // scripts/check on develop, minus its network steps: npm ci and cargo fetch run in setup; npm audit and the advisories
  // part of cargo deny stay in CI. cargo deny's bans, licenses and sources need no network.
  // The tests that need Docker (tests/backup.rs and tests/start.rs) fail here, since a run's container has none and is
  // given none; CI runs them. So the test gate runs every test whatever fails, and names each in its report: what fails
  // on the base commit too is listed as failing before, and any other failure is charged to the change. cargo nextest
  // runs no documentation tests, and a report that lacks them would hide their failure, so they are a gate of their own.
  gates: [
    { name: "format", run: "cargo fmt --all --check" },
    { name: "lint", run: "cargo clippy --all-targets --locked --offline -- -D warnings" },
    { name: "docs", run: 'RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --locked --offline' },
    { name: "frontend", run: "npm run --silent check && npm run --silent types:check && npm run --silent build && node scripts/public-bundle-check.mjs" },
    { name: "fixture", run: "node scripts/rich-text-fixture.mjs --check" },
    { name: "shear", run: "cargo shear --deny-warnings --locked" },
    { name: "deny", run: "cargo deny --locked --offline check bans licenses sources" },
    {
      name: "test", run: `${db} cargo nextest run --locked --offline --config-file /opt/conveyor/nextest.toml`,
      report: { format: "junit", path: "target/nextest/default/junit.xml" },
    },
    { name: "doctest", run: "cargo test --doc --locked --offline" },
    { name: "frontend-test", run: "npm run --silent test" },
  ],
  // The change is looked at in a browser. Each version runs in a run container of its own, so its db service is fresh;
  // migrate:fresh and the default seeder, which gives the same demo content every time (no network, no random text),
  // make the old and the new version comparable. The test account is the seeded one. Seymour has no browser tests and no
  // Playwright in its lockfile, so Conveyor's own Playwright 1.59.1 is used. Pictures go to the conveyor-evidence branch
  // of the repository (see GitHubForge.upload), so they are public where the repository is.
  browser: {
    prepare: [
      "npm run --silent build",
      "cargo build --locked --offline",
      "cp .env.example .env",
      `${app} ${seymour} key:generate`,
      `${app} ${seymour} migrate:fresh`,
      `${app} ${seymour} db:seed`,
    ],
    start: `${app} exec ${seymour}`,
    port: 8000,
    ready: "/up",
    startTimeout: "4m",
    signIn: {
      at: "/login",
      fields: [{ selector: 'input[name="email"]', value: "test@example.com" }, { selector: 'input[name="password"]', value: "password" }],
      submit: 'button[type="submit"]',
    },
    visible: ["resources/**", "public/**", "src/**"],
    image: "mcr.microsoft.com/playwright:v1.59.1-noble@sha256:b0ab6f3cb99aa7803adbc14d9027ec1785fc6e433b97e134e0f8fe61683b6b53",
    playwright: "1.59.1",
    conveyorPlaywright: true,
    // Its layout asks the font host for fonts; the page is whole without them, so a failed request is no offline state.
    optionalHosts: ["fonts.bunny.net"],
    // Ticket checks are used once, as evidence, and one still failing after 2 rounds opens the pull request with "Not
    // met". There is no `tests`: Seymour has no browser tests, and none is added to it. The checks run in Conveyor's own
    // Playwright, which the browser container carries at the pinned version.
    ticketChecks: "evidence",
    unmet: "open",
  },
  workflow: "ticket-to-merge-request-browser",
  // The browser workflow already waits for a person to approve every plan; careful-development would only drop the pictures.
  labels: { "conveyor:careful": "ticket-to-merge-request-browser" },
});
