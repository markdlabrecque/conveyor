// Made-up browser settings for a project with no browser tests and no Playwright of its own: Conveyor's Playwright runs
// the ticket checks once, as evidence, and one still failing opens the change request with "Not met".
import type { BrowserSettings } from "@conveyor/kernel";

export const EVIDENCE_BROWSER: BrowserSettings = {
  prepare: ["npm run --silent build"],
  start: "node app.js",
  port: 8000,
  ready: "/up",
  startTimeout: "4m",
  signIn: {
    at: "/login",
    fields: [{ selector: 'input[name="email"]', value: "test@example.com" }, { selector: 'input[name="password"]', value: "password" }],
    submit: 'button[type="submit"]',
  },
  visible: ["src/**"],
  image: "mcr.microsoft.com/playwright:v1.59.1-noble@sha256:b0ab6f3cb99aa7803adbc14d9027ec1785fc6e433b97e134e0f8fe61683b6b53",
  playwright: "1.59.1",
  conveyorPlaywright: true,
  optionalHosts: ["fonts.example.com"],
  ticketChecks: "evidence",
  unmet: "open",
};
